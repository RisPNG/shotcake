import Gtk from 'gi://Gtk?version=4.0';

import {showSettings} from './settings.js';

const application = new Gtk.Application({application_id: 'com.rispeng.Shotcake.Settings'});
application.connect('activate', () => showSettings(application));
application.run([]);
