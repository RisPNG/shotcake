use std::borrow::Cow;
use std::io;
use std::ops::Range;
use std::os::fd::AsRawFd;

use anyhow::{Context, Result, ensure};
use serde::Serialize;
use x11rb::connection::Connection;
use x11rb::image::{BitsPerPixel, Image, ImageOrder, PixelLayout};
use x11rb::protocol::xproto::{
    Atom, AtomEnum, ClientMessageEvent, ConfigureWindowAux, ConnectionExt as _, CreateWindowAux,
    EventMask, GrabMode, GrabStatus, Gravity, ImageFormat, MapState, StackMode, Visualid, Window,
    WindowClass,
};
use x11rb::protocol::{Event, composite, randr, shape, shm, xfixes};
use x11rb::rust_connection::RustConnection;
use x11rb::{COPY_DEPTH_FROM_PARENT, CURRENT_TIME};

use crate::capture::{Frame, Rect, Target};

const ESCAPE: u32 = 0xff1b;

#[derive(Serialize)]
pub struct Layout {
    bounds: Rect,
    active_monitor: String,
    monitors: Vec<Monitor>,
    windows: Vec<DesktopWindow>,
}

#[derive(Serialize)]
struct Monitor {
    id: String,
    rect: Rect,
}

#[derive(Serialize)]
struct DesktopWindow {
    id: Window,
    title: String,
}

pub struct Desktop {
    connection: RustConnection,
    screen: usize,
}

impl Desktop {
    pub fn connect() -> Result<Self> {
        let (connection, screen) = x11rb::connect(None).context("Connect to the X11 desktop")?;
        Ok(Self { connection, screen })
    }

    pub fn layout(&self) -> Result<Layout> {
        let connection = &self.connection;
        let root = connection.setup().roots[self.screen].root;
        let bounds = self.display_bounds()?;
        let monitors = self.monitors(bounds)?;
        let active_monitor = self.monitor_at_pointer(&monitors)?.id.clone();
        let mut windows = Vec::new();

        if let Ok(cookie) = composite::query_version(connection, 0, 4)
            && let Ok(version) = cookie.reply()
            && (version.major_version, version.minor_version) >= (0, 2)
        {
            let stacking = atom(connection, b"_NET_CLIENT_LIST_STACKING")?;
            let name = atom(connection, b"_NET_WM_NAME")?;
            let utf8 = atom(connection, b"UTF8_STRING")?;
            let window_type = atom(connection, b"_NET_WM_WINDOW_TYPE")?;
            let desktop_type = atom(connection, b"_NET_WM_WINDOW_TYPE_DESKTOP")?;
            let dock_type = atom(connection, b"_NET_WM_WINDOW_TYPE_DOCK")?;
            let reply = connection
                .get_property(false, root, stacking, AtomEnum::WINDOW, 0, u32::MAX)?
                .reply()?;
            let children: Vec<_> = match reply.value32() {
                Some(values) => values.collect(),
                None => connection.query_tree(root)?.reply()?.children,
            };
            for id in children.into_iter().rev() {
                let Ok(attributes) = connection.get_window_attributes(id)?.reply() else {
                    continue;
                };
                if attributes.map_state != MapState::VIEWABLE || attributes.override_redirect {
                    continue;
                }
                let Ok(types) = connection
                    .get_property(false, id, window_type, AtomEnum::ATOM, 0, 8)?
                    .reply()
                else {
                    continue;
                };
                if types.value32().is_some_and(|mut values| {
                    values.any(|kind| kind == desktop_type || kind == dock_type)
                }) {
                    continue;
                }
                let Ok(mut title) = connection
                    .get_property(false, id, name, utf8, 0, 1024)?
                    .reply()
                else {
                    continue;
                };
                if title.value.is_empty() {
                    let Ok(legacy) = connection
                        .get_property(false, id, AtomEnum::WM_NAME, AtomEnum::STRING, 0, 1024)?
                        .reply()
                    else {
                        continue;
                    };
                    title = legacy;
                }
                let text = String::from_utf8_lossy(&title.value);
                let caption = text.trim_matches(char::from(0)).trim();
                if !caption.is_empty() {
                    windows.push(DesktopWindow {
                        id,
                        title: caption.to_owned(),
                    });
                }
            }
        }
        Ok(Layout {
            bounds,
            active_monitor,
            monitors,
            windows,
        })
    }

    pub fn place_window(&self, window: Window, monitor: Option<&str>, top: bool) -> Result<()> {
        let connection = &self.connection;
        let root = connection.setup().roots[self.screen].root;
        let bounds = self.display_bounds()?;
        let monitors = self.monitors(bounds)?;
        let monitor = match monitor.and_then(|id| monitors.iter().find(|monitor| monitor.id == id))
        {
            Some(monitor) => monitor,
            None => self.monitor_at_pointer(&monitors)?,
        };
        let geometry = connection.get_geometry(window)?.reply()?;
        let available = monitor.rect;
        let screen_top = available.y;
        let screen_bottom = screen_top + available.height as i32;
        let desktop = connection
            .get_property(
                false,
                root,
                atom(connection, b"_NET_CURRENT_DESKTOP")?,
                AtomEnum::CARDINAL,
                0,
                1,
            )?
            .reply()?;
        let workarea = connection
            .get_property(
                false,
                root,
                atom(connection, b"_NET_WORKAREA")?,
                AtomEnum::CARDINAL,
                desktop
                    .value32()
                    .and_then(|mut values| values.next())
                    .unwrap_or(0)
                    * 4,
                4,
            )?
            .reply()?;
        let (work_top, work_bottom) = workarea
            .value32()
            .and_then(|mut values| {
                values.next()?;
                let y = values.next()? as i32;
                values.next()?;
                let height = values.next()? as i32;
                let top = y.max(screen_top);
                let bottom = (y + height).min(screen_bottom);
                (top < bottom).then_some((top, bottom))
            })
            .unwrap_or((screen_top, screen_bottom));
        let x = available.x + (available.width as i32 - i32::from(geometry.width)).max(0) / 2;
        let height = i32::from(geometry.height);
        let margin = 16.min((work_bottom - work_top - height).max(0));
        let y = if top {
            work_top + margin
        } else {
            (work_bottom - height - margin).max(work_top)
        };

        let move_window = atom(connection, b"_NET_MOVERESIZE_WINDOW")?;
        let wm_state = atom(connection, b"_NET_WM_STATE")?;
        let supported = connection
            .get_property(
                false,
                root,
                atom(connection, b"_NET_SUPPORTED")?,
                AtomEnum::ATOM,
                0,
                u32::MAX,
            )?
            .reply()?;
        let supported: Vec<_> = supported.value32().into_iter().flatten().collect();
        let mask = EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY;
        if supported.contains(&wm_state) {
            let above = atom(connection, b"_NET_WM_STATE_ABOVE")?;
            let skip_taskbar = atom(connection, b"_NET_WM_STATE_SKIP_TASKBAR")?;
            connection
                .send_event(
                    false,
                    root,
                    mask,
                    ClientMessageEvent::new(32, window, wm_state, [1, above, skip_taskbar, 1, 0]),
                )?
                .check()?;
        }

        if supported.contains(&move_window) {
            let flags = u32::from(Gravity::STATIC) | (1 << 8) | (1 << 9) | (1 << 12);
            connection
                .send_event(
                    false,
                    root,
                    mask,
                    ClientMessageEvent::new(
                        32,
                        window,
                        move_window,
                        [flags, x as u32, y as u32, 0, 0],
                    ),
                )?
                .check()?;
        } else {
            connection
                .configure_window(
                    window,
                    &ConfigureWindowAux::new()
                        .x(x)
                        .y(y)
                        .stack_mode(StackMode::ABOVE),
                )?
                .check()?;
        }
        Ok(())
    }

    pub fn window_rect(&self, window: Window) -> Result<Rect> {
        let connection = &self.connection;
        let root = connection.setup().roots[self.screen].root;
        let geometry = connection.get_geometry(window)?;
        let origin = connection.translate_coordinates(window, root, 0, 0)?;
        let geometry = geometry.reply()?;
        let origin = origin.reply()?;
        Ok(Rect {
            x: i32::from(origin.dst_x),
            y: i32::from(origin.dst_y),
            width: u32::from(geometry.width),
            height: u32::from(geometry.height),
        })
    }

    pub fn outline_region(&self, rect: Rect, [red, green, blue]: [u16; 3]) -> Result<()> {
        let connection = &self.connection;
        let screen = &connection.setup().roots[self.screen];
        let version = xfixes::query_version(connection, 2, 0)?.reply()?;
        ensure!(
            version.major_version >= 2,
            "Selection outlines require XFixes 2"
        );
        let pixel = connection
            .alloc_color(screen.default_colormap, red, green, blue)?
            .reply()?
            .pixel;
        let empty = connection.generate_id()?;
        xfixes::create_region(connection, empty, &[])?.check()?;

        let line = 2;
        let right = rect.x + i32::try_from(rect.width)?;
        let bottom = rect.y + i32::try_from(rect.height)?;
        let edges = [
            (rect.x - line, rect.y - line, rect.width + 4, 2),
            (rect.x - line, bottom, rect.width + 4, 2),
            (rect.x - line, rect.y, 2, rect.height),
            (right, rect.y, 2, rect.height),
        ];
        for (x, y, width, height) in edges {
            let window = connection.generate_id()?;
            connection
                .create_window(
                    COPY_DEPTH_FROM_PARENT,
                    window,
                    screen.root,
                    i16::try_from(x)?,
                    i16::try_from(y)?,
                    u16::try_from(width)?,
                    u16::try_from(height)?,
                    0,
                    WindowClass::INPUT_OUTPUT,
                    screen.root_visual,
                    &CreateWindowAux::new()
                        .override_redirect(1)
                        .background_pixel(pixel),
                )?
                .check()?;
            xfixes::set_window_shape_region(connection, window, shape::SK::INPUT, 0, 0, empty)?
                .check()?;
            connection.map_window(window)?.check()?;
        }
        io::copy(&mut io::stdin().lock(), &mut io::sink())?;
        Ok(())
    }

    fn display_bounds(&self) -> Result<Rect> {
        let connection = &self.connection;
        let root = connection.setup().roots[self.screen].root;
        let geometry = connection.get_geometry(root)?.reply()?;
        Ok(Rect {
            x: 0,
            y: 0,
            width: u32::from(geometry.width),
            height: u32::from(geometry.height),
        })
    }

    fn monitors(&self, bounds: Rect) -> Result<Vec<Monitor>> {
        let connection = &self.connection;
        let root = connection.setup().roots[self.screen].root;
        let mut monitors = Vec::new();
        if let Ok(cookie) = randr::get_monitors(connection, root, true)
            && let Ok(reply) = cookie.reply()
        {
            for monitor in reply.monitors {
                let name = connection.get_atom_name(monitor.name)?.reply()?.name;
                monitors.push(Monitor {
                    id: String::from_utf8_lossy(&name).into_owned(),
                    rect: Rect {
                        x: i32::from(monitor.x),
                        y: i32::from(monitor.y),
                        width: u32::from(monitor.width),
                        height: u32::from(monitor.height),
                    },
                });
            }
        }

        if monitors.is_empty() {
            monitors.push(Monitor {
                id: "Screen".to_owned(),
                rect: bounds,
            });
        }
        Ok(monitors)
    }

    fn monitor_at_pointer<'a>(&self, monitors: &'a [Monitor]) -> Result<&'a Monitor> {
        let connection = &self.connection;
        let root = connection.setup().roots[self.screen].root;
        let pointer = connection.query_pointer(root)?.reply()?;
        let x = i32::from(pointer.root_x);
        let y = i32::from(pointer.root_y);
        Ok(monitors
            .iter()
            .find(|monitor| {
                let rect = monitor.rect;
                x >= rect.x
                    && y >= rect.y
                    && x < rect.x + rect.width as i32
                    && y < rect.y + rect.height as i32
            })
            .unwrap_or(&monitors[0]))
    }

    pub fn source(self, target: Target, include_cursor: bool) -> Result<Source> {
        let connection = &self.connection;
        let screen = &connection.setup().roots[self.screen];
        let bounds = self.display_bounds()?;
        if include_cursor {
            xfixes::query_version(connection, 1, 0)?
                .reply()
                .context("Including the cursor requires XFixes")?;
        }

        let display_cover = if matches!(&target, Target::All | Target::Region(_)) {
            self.monitors(bounds)?
        } else {
            Vec::new()
        };
        let (drawable, rect, visual, depth, window) = match target {
            Target::Window(id) => {
                let attributes = connection.get_window_attributes(id)?.reply()?;
                ensure!(
                    attributes.map_state == MapState::VIEWABLE,
                    "The selected window is no longer visible"
                );
                composite::query_version(connection, 0, 4)?
                    .reply()
                    .context("Isolated window capture requires XComposite")?;
                let geometry = connection.get_geometry(id)?.reply()?;
                composite::redirect_window(connection, id, composite::Redirect::AUTOMATIC)?
                    .check()
                    .context("The X server could not isolate the selected window")?;
                let pixmap = connection.generate_id()?;
                composite::name_window_pixmap(connection, id, pixmap)?
                    .check()
                    .context("Read the selected window's redirected pixels")?;
                (
                    pixmap,
                    Rect {
                        x: 0,
                        y: 0,
                        width: u32::from(geometry.width),
                        height: u32::from(geometry.height),
                    },
                    attributes.visual,
                    geometry.depth,
                    Some(id),
                )
            }
            Target::Monitor(id) => {
                let monitor = self
                    .monitors(bounds)?
                    .into_iter()
                    .find(|monitor| monitor.id == id)
                    .context("The selected monitor is no longer connected")?;
                (
                    screen.root,
                    monitor.rect,
                    screen.root_visual,
                    screen.root_depth,
                    None,
                )
            }
            Target::Region(rect) => (
                screen.root,
                rect,
                screen.root_visual,
                screen.root_depth,
                None,
            ),
            Target::All => {
                let (left, top, right, bottom) = display_cover.iter().fold(
                    (i32::MAX, i32::MAX, i32::MIN, i32::MIN),
                    |(left, top, right, bottom), monitor| {
                        let area = monitor.rect;
                        (
                            left.min(area.x),
                            top.min(area.y),
                            right.max(area.x + area.width as i32),
                            bottom.max(area.y + area.height as i32),
                        )
                    },
                );
                let rect = Rect {
                    x: left,
                    y: top,
                    width: (right - left) as u32,
                    height: (bottom - top) as u32,
                };
                (
                    screen.root,
                    rect,
                    screen.root_visual,
                    screen.root_depth,
                    None,
                )
            }
        };

        if window.is_none() {
            ensure!(
                rect.x >= 0
                    && rect.y >= 0
                    && u32::try_from(rect.x)?.saturating_add(rect.width) <= bounds.width
                    && u32::try_from(rect.y)?.saturating_add(rect.height) <= bounds.height,
                "The selected region is outside the X11 desktop"
            );
        }
        ensure!(rect.width > 0 && rect.height > 0, "The selection is empty");
        let format = connection
            .setup()
            .pixmap_formats
            .iter()
            .find(|format| format.depth == depth)
            .context("Unsupported X11 pixel depth")?;
        let bits_per_row = u64::from(format.bits_per_pixel) * u64::from(rect.width);
        let pad = u64::from(format.scanline_pad);
        let bytes = bits_per_row.div_ceil(pad) * pad / 8 * u64::from(rect.height);
        let shared = SharedImage::new(connection, usize::try_from(bytes)?).ok();
        let gaps = if display_cover.is_empty() {
            Vec::new()
        } else {
            display_gaps(rect, &display_cover)
        };
        Ok(Source {
            desktop: self,
            drawable,
            rect,
            visual,
            depth,
            window,
            include_cursor,
            shared,
            gaps,
        })
    }

    pub fn grab(self, target: Target, include_cursor: bool) -> Result<Frame> {
        self.source(target, include_cursor)?.frame()
    }
}

pub struct Source {
    desktop: Desktop,
    drawable: u32,
    rect: Rect,
    visual: Visualid,
    depth: u8,
    window: Option<Window>,
    include_cursor: bool,
    shared: Option<SharedImage>,
    gaps: Vec<Range<usize>>,
}

impl Source {
    pub fn frame(&mut self) -> Result<Frame> {
        let connection = &self.desktop.connection;
        if let Some(window) = self.window {
            let attributes = connection.get_window_attributes(window)?;
            let geometry = connection.get_geometry(window)?;
            let attributes = attributes.reply()?;
            let geometry = geometry.reply()?;
            ensure!(
                attributes.map_state == MapState::VIEWABLE
                    && u32::from(geometry.width) == self.rect.width
                    && u32::from(geometry.height) == self.rect.height,
                "The recorded window was hidden or resized"
            );
        }

        let width = u16::try_from(self.rect.width)?;
        let height = u16::try_from(self.rect.height)?;
        let x = i16::try_from(self.rect.x)?;
        let y = i16::try_from(self.rect.y)?;
        let image = if let Some(shared) = &self.shared {
            let reply = shm::get_image(
                connection,
                self.drawable,
                x,
                y,
                width,
                height,
                u32::MAX,
                ImageFormat::Z_PIXMAP.into(),
                shared.segment,
                0,
            )?
            .reply()?;
            let bytes = usize::try_from(reply.size)?;
            ensure!(
                bytes <= shared.size,
                "The X11 frame exceeds the shared buffer"
            );
            let format = connection
                .setup()
                .pixmap_formats
                .iter()
                .find(|format| format.depth == self.depth)
                .context("Unsupported X11 pixel depth")?;
            let data = unsafe { std::slice::from_raw_parts(shared.pointer.cast::<u8>(), bytes) };
            Image::new(
                width,
                height,
                format.scanline_pad.try_into()?,
                self.depth,
                format.bits_per_pixel.try_into()?,
                connection.setup().image_byte_order.try_into()?,
                Cow::Borrowed(data),
            )?
        } else {
            Image::get(connection, self.drawable, x, y, width, height)?.0
        };
        let visual = connection.setup().roots[self.desktop.screen]
            .allowed_depths
            .iter()
            .flat_map(|depth| &depth.visuals)
            .find(|visual| visual.visual_id == self.visual)
            .context("The X11 visual is unavailable")?;

        let size = usize::from(width) * usize::from(height) * 4;
        let mut pixels = Vec::with_capacity(size);
        if image.bits_per_pixel() == BitsPerPixel::B32
            && image.byte_order() == ImageOrder::LsbFirst
            && (visual.red_mask, visual.green_mask, visual.blue_mask) == (0xff0000, 0xff00, 0xff)
        {
            for bgra in image.data().chunks_exact(4) {
                pixels.extend([bgra[2], bgra[1], bgra[0], 255]);
            }
        } else {
            let layout = PixelLayout::from_visual_type(*visual)?;
            for y in 0..height {
                for x in 0..width {
                    let (red, green, blue) = layout.decode(image.get_pixel(x, y));
                    pixels.extend([(red >> 8) as u8, (green >> 8) as u8, (blue >> 8) as u8, 255]);
                }
            }
        }
        ensure!(
            pixels.len() == size,
            "The X11 frame has an unexpected stride"
        );
        if self.include_cursor {
            let root = connection.setup().roots[self.desktop.screen].root;
            let cursor = xfixes::get_cursor_image(connection)?;
            let (capture_x, capture_y) = if let Some(window) = self.window {
                let origin = connection
                    .translate_coordinates(window, root, 0, 0)?
                    .reply()?;
                (i32::from(origin.dst_x), i32::from(origin.dst_y))
            } else {
                (self.rect.x, self.rect.y)
            };
            let cursor = cursor.reply()?;
            let cursor_x = i32::from(cursor.x) - i32::from(cursor.xhot) - capture_x;
            let cursor_y = i32::from(cursor.y) - i32::from(cursor.yhot) - capture_y;
            let right = (cursor_x + i32::from(cursor.width)).min(i32::from(width));
            let bottom = (cursor_y + i32::from(cursor.height)).min(i32::from(height));
            for y in cursor_y.max(0)..bottom {
                for x in cursor_x.max(0)..right {
                    let index = (y - cursor_y) as usize * usize::from(cursor.width)
                        + (x - cursor_x) as usize;
                    let [alpha, r, g, b] = cursor.cursor_image[index].to_be_bytes();
                    let remaining = u16::from(255 - alpha);
                    let index = (y as usize * usize::from(width) + x as usize) * 4;
                    for (channel, overlay) in pixels[index..index + 3].iter_mut().zip([r, g, b]) {
                        let background = (u16::from(*channel) * remaining + 127) / 255;
                        *channel = overlay.saturating_add(background as u8);
                    }
                }
            }
        }
        for gap in &self.gaps {
            for pixel in pixels[gap.clone()].chunks_exact_mut(4) {
                pixel.copy_from_slice(&[0, 0, 0, 255]);
            }
        }
        Ok(Frame {
            width: self.rect.width,
            height: self.rect.height,
            pixels,
        })
    }
}

fn display_gaps(rect: Rect, monitors: &[Monitor]) -> Vec<Range<usize>> {
    let right = rect.x + rect.width as i32;
    let bottom = rect.y + rect.height as i32;
    let mut gaps = Vec::new();
    let mut visible = Vec::with_capacity(monitors.len());
    for y in rect.y..bottom {
        visible.clear();
        visible.extend(monitors.iter().filter_map(|monitor| {
            let area = monitor.rect;
            let start = area.x.max(rect.x);
            let end = (area.x + area.width as i32).min(right);
            (y >= area.y && y < area.y + area.height as i32 && start < end).then_some((start, end))
        }));
        visible.sort_unstable();

        let row = (y - rect.y) as usize * rect.width as usize;
        let to_byte = |x| (row + (x - rect.x) as usize) * 4;
        let mut edge = rect.x;
        for &(start, end) in &visible {
            if start > edge {
                gaps.push(to_byte(edge)..to_byte(start));
            }
            edge = edge.max(end);
        }
        if edge < right {
            gaps.push(to_byte(edge)..to_byte(right));
        }
    }
    gaps
}

struct SharedImage {
    segment: shm::Seg,
    pointer: *mut libc::c_void,
    size: usize,
}

impl SharedImage {
    fn new(connection: &RustConnection, size: usize) -> Result<Self> {
        let version = shm::query_version(connection)?.reply()?;
        ensure!((version.major_version, version.minor_version) >= (1, 2));
        let segment = connection.generate_id()?;
        let reply =
            shm::create_segment(connection, segment, u32::try_from(size)?, false)?.reply()?;
        let pointer = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                size,
                libc::PROT_READ,
                libc::MAP_SHARED,
                reply.shm_fd.as_raw_fd(),
                0,
            )
        };
        if pointer == libc::MAP_FAILED {
            return Err(io::Error::last_os_error().into());
        }
        Ok(Self {
            segment,
            pointer,
            size,
        })
    }
}

impl Drop for SharedImage {
    fn drop(&mut self) {
        unsafe {
            libc::munmap(self.pointer, self.size);
        }
    }
}

fn atom(connection: &RustConnection, name: &[u8]) -> Result<Atom> {
    Ok(connection.intern_atom(false, name)?.reply()?.atom)
}

pub fn pick_region() -> Result<Option<Rect>> {
    let desktop = Desktop::connect()?;
    let connection = &desktop.connection;
    let setup = connection.setup();
    let screen = &setup.roots[desktop.screen];
    let root = screen.root;
    let key_map = connection
        .get_keyboard_mapping(setup.min_keycode, setup.max_keycode - setup.min_keycode + 1)?
        .reply()?;
    let escape = key_map
        .keysyms
        .chunks_exact(usize::from(key_map.keysyms_per_keycode))
        .position(|row| row.contains(&ESCAPE))
        .context("The X11 keymap has no Escape key")?;
    let escape = setup.min_keycode + u8::try_from(escape)?;
    let font = connection.generate_id()?;
    connection.open_font(font, b"cursor")?.check()?;
    let cursor = connection.generate_id()?;
    connection
        .create_glyph_cursor(
            cursor,
            font,
            font,
            34,
            35,
            0,
            0,
            0,
            u16::MAX,
            u16::MAX,
            u16::MAX,
        )?
        .check()?;
    connection.close_font(font)?;
    let keyboard = connection
        .grab_keyboard(false, root, CURRENT_TIME, GrabMode::ASYNC, GrabMode::ASYNC)?
        .reply()?;
    ensure!(
        keyboard.status == GrabStatus::SUCCESS,
        "The X11 keyboard is busy"
    );
    let pointer = connection
        .grab_pointer(
            false,
            root,
            EventMask::BUTTON_PRESS | EventMask::BUTTON_RELEASE | EventMask::POINTER_MOTION,
            GrabMode::ASYNC,
            GrabMode::ASYNC,
            root,
            cursor,
            CURRENT_TIME,
        )?
        .reply()?;
    ensure!(
        pointer.status == GrabStatus::SUCCESS,
        "The X11 pointer is busy"
    );

    let mut borders = Vec::with_capacity(4);
    for _ in 0..4 {
        let id = connection.generate_id()?;
        connection
            .create_window(
                COPY_DEPTH_FROM_PARENT,
                id,
                root,
                0,
                0,
                1,
                1,
                1,
                WindowClass::INPUT_OUTPUT,
                screen.root_visual,
                &CreateWindowAux::new()
                    .override_redirect(1)
                    .background_pixel(screen.white_pixel)
                    .border_pixel(screen.black_pixel),
            )?
            .check()?;
        borders.push(id);
    }
    let mut start = None;
    loop {
        match connection.wait_for_event()? {
            Event::ButtonPress(event) if event.detail == 1 => {
                start = Some((event.root_x, event.root_y));
            }
            Event::MotionNotify(event) => {
                if let Some((left, top)) = start {
                    let width = left.abs_diff(event.root_x).max(1);
                    let height = top.abs_diff(event.root_y).max(1);
                    let (left, right) = (left.min(event.root_x), left.max(event.root_x));
                    let (top, bottom) = (top.min(event.root_y), top.max(event.root_y));
                    let edges = [
                        (left, top, width, 1),
                        (left, bottom, width, 1),
                        (left, top, 1, height),
                        (right, top, 1, height),
                    ];
                    for (id, (x, y, w, h)) in borders.iter().copied().zip(edges) {
                        connection.configure_window(
                            id,
                            &ConfigureWindowAux::new()
                                .x(i32::from(x))
                                .y(i32::from(y))
                                .width(u32::from(w))
                                .height(u32::from(h)),
                        )?;
                        connection.map_window(id)?;
                    }
                    connection.flush()?;
                }
            }
            Event::ButtonRelease(event) if event.detail == 1 => {
                let Some((x, y)) = start else {
                    continue;
                };
                let width = i32::from(x).abs_diff(i32::from(event.root_x));
                let height = i32::from(y).abs_diff(i32::from(event.root_y));
                if width > 0 && height > 0 {
                    return Ok(Some(Rect {
                        x: i32::from(x.min(event.root_x)),
                        y: i32::from(y.min(event.root_y)),
                        width,
                        height,
                    }));
                }
                for id in &borders {
                    connection.unmap_window(*id)?;
                }
                start = None;
            }
            Event::KeyPress(event) if event.detail == escape => return Ok(None),
            Event::ButtonPress(event) if event.detail == 3 => return Ok(None),
            _ => {}
        }
    }
}
