/* Mirrors the enums used by the Plasma plugin so the settings keep the same
 * meaning across both ports. */

export const BlurMode = {
    MAXIMIZED_OR_FULLSCREEN: 0,
    ACTIVE_WINDOW: 1,
    WINDOW_PRESENT: 2,
    VIDEO_PAUSED: 3,
    ALWAYS: 4,
    NEVER: 5,
};

export const MuteMode = {
    MAXIMIZED_OR_FULLSCREEN: 0,
    ACTIVE_WINDOW: 1,
    WINDOW_PRESENT: 2,
    NEVER: 4,
    ALWAYS: 5,
};

export const FillMode = {
    STRETCH: 0,
    FIT: 1,
    CROP: 2,
};

export const ChangeWallpaperMode = {
    NEVER: 0,
    SLIDESHOW: 1,
    ON_A_TIMER: 2,
};

/* Window conditions shared by the pause/blur/mute/speed modes. `state` is the
 * object produced by WindowMonitor.getState(). */
export function windowConditionMet(mode, state) {
    switch (mode) {
    case 0:
        return state.hasMaximizedOrFullscreen;
    case 1:
        return state.hasActiveWindow;
    case 2:
        return state.hasVisibleWindow;
    default:
        return false;
    }
}
