import Gio from 'gi://Gio';

const UPOWER_BUS = 'org.freedesktop.UPower';
const UPOWER_PATH = '/org/freedesktop/UPower/devices/DisplayDevice';
const UPOWER_DEVICE_IFACE = 'org.freedesktop.UPower.Device';

/* Battery percentage/charging state from UPower's aggregated display device.
 * Systems without a battery simply never report low power. */
export class PowerMonitor {
    constructor(logger) {
        this._log = logger;
        this._proxy = null;
        this._cancellable = new Gio.Cancellable();
        this._signalId = 0;

        this.percentage = 100;
        this.onBattery = false;
        this.onChanged = null;
    }

    start() {
        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SYSTEM,
            Gio.DBusProxyFlags.DO_NOT_AUTO_START,
            null, UPOWER_BUS, UPOWER_PATH, UPOWER_DEVICE_IFACE,
            this._cancellable,
            (source, res) => {
                try {
                    this._proxy = Gio.DBusProxy.new_for_bus_finish(res);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        this._log.debug(`UPower unavailable: ${e}`);
                    return;
                }
                this._signalId = this._proxy.connect('g-properties-changed', () => this._sync());
                this._sync();
            });
    }

    _sync() {
        if (!this._proxy)
            return;

        const percentage = this._proxy.get_cached_property('Percentage');
        const state = this._proxy.get_cached_property('State');
        const isPresent = this._proxy.get_cached_property('IsPresent');

        if (percentage)
            this.percentage = percentage.get_double();

        /* UPower State: 1 charging, 2 discharging, 3 empty, 4 fully charged */
        const stateValue = state ? state.get_uint32() : 0;
        const present = isPresent ? isPresent.get_boolean() : false;
        this.onBattery = present && (stateValue === 2 || stateValue === 3);

        if (this.onChanged)
            this.onChanged();
    }

    isLow(threshold) {
        return this.onBattery && this.percentage <= threshold;
    }

    stop() {
        this._cancellable.cancel();
        if (this._proxy && this._signalId) {
            this._proxy.disconnect(this._signalId);
            this._signalId = 0;
        }
        this._proxy = null;
    }
}

/* Monitor power-save state (DPMS). Mutter publishes it on the session bus;
 * 0 means the monitors are on, anything above that is some flavour of off. */
export class ScreenPowerMonitor {
    constructor(logger) {
        this._log = logger;
        this._proxy = null;
        this._signalId = 0;
        this._cancellable = new Gio.Cancellable();
        this.screenOff = false;
        this.onChanged = null;
    }

    start() {
        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SESSION,
            Gio.DBusProxyFlags.DO_NOT_AUTO_START,
            null,
            'org.gnome.Mutter.DisplayConfig',
            '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig',
            this._cancellable,
            (source, res) => {
                try {
                    this._proxy = Gio.DBusProxy.new_for_bus_finish(res);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        this._log.debug(`DisplayConfig unavailable: ${e}`);
                    return;
                }
                this._signalId = this._proxy.connect('g-properties-changed', () => this._sync());
                this._sync();
            });
    }

    _sync() {
        if (!this._proxy)
            return;

        const value = this._proxy.get_cached_property('PowerSaveMode');
        if (!value)
            return;

        const mode = value.get_int32();
        const off = mode > 0;
        if (off === this.screenOff)
            return;

        this.screenOff = off;
        this._log.debug(`power save mode ${mode}`);
        if (this.onChanged)
            this.onChanged();
    }

    stop() {
        this._cancellable.cancel();
        if (this._proxy && this._signalId) {
            this._proxy.disconnect(this._signalId);
            this._signalId = 0;
        }
        this._proxy = null;
    }
}
