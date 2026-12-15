import Gio from 'gi://Gio';

import {showAbout, showSettings} from './settings.js';

export function runApplication(application, {showSelector, closeSelector} = {}) {
    const settings = Gio.SimpleAction.new('settings', null);
    settings.connect('activate', () => {
        showSettings(application);
        closeSelector?.();
    });
    application.add_action(settings);

    const about = Gio.SimpleAction.new('about', null);
    about.connect('activate', () => showAbout(application));
    application.add_action(about);

    let [command] = ARGV;
    application.connect('activate', () => {
        const action = command;
        command = null;
        if (action)
            application.activate_action(action, null);
        else if (showSelector)
            showSelector();
        else
            showSettings(application);
    });

    if (command) {
        application.connect('handle-local-options', () => {
            application.register(null);
            if (!application.get_is_remote())
                return -1;
            if (application.has_action(command))
                application.activate_action(command, null);
            else if (command === 'settings' && !showSelector)
                application.activate();
            else {
                console.error('An earlier Shotcake is still running. Close its windows and copy something else before trying again.');
                return 1;
            }
            application.get_dbus_connection().flush_sync(null);
            return 0;
        });
    }
    return application.run([]);
}
