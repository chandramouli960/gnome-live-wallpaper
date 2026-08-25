export class Logger {
    constructor(prefix) {
        this._prefix = prefix;
        this.enabled = false;
    }

    debug(...args) {
        if (this.enabled)
            console.log(`${this._prefix}`, ...args);
    }

    warn(...args) {
        console.warn(`${this._prefix}`, ...args);
    }

    error(...args) {
        console.error(`${this._prefix}`, ...args);
    }
}
