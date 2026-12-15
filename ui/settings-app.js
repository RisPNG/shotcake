import Gtk from 'gi://Gtk?version=4.0';
import System from 'system';

import {runApplication} from './application.js';

const application = new Gtk.Application({application_id: 'com.rispeng.Shotcake.Settings'});
System.exit(runApplication(application));
