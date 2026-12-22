import { createPresenceComponent, motionTokens } from "@fluentui/react-motion";

/**
 * Fluent 2 Motion primitives built on `@fluentui/react-motion` (Operate mode: crisp 150–220ms).
 * Function-form definitions dynamically honor BOTH in-app `data-rb-motion="reduced"` AND OS reduced motion!
 */

function isReducedMotionActive(): boolean {
  if (typeof document !== "undefined" && document.documentElement.dataset.rbMotion === "reduced") {
    return true;
  }
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
    return true;
  }
  return false;
}

export const PanelSlideRight = createPresenceComponent(() => {
  const reduced = isReducedMotionActive();
  return {
    enter: {
      keyframes: reduced
        ? [{ opacity: 1 }, { opacity: 1 }]
        : [
            { opacity: 0, transform: "translate3d(18px, 0, 0)" },
            { opacity: 1, transform: "translate3d(0, 0, 0)" },
          ],
      duration: reduced ? 1 : motionTokens.durationNormal,
      easing: motionTokens.curveDecelerateMid,
    },
    exit: {
      keyframes: reduced
        ? [{ opacity: 0 }, { opacity: 0 }]
        : [
            { opacity: 1, transform: "translate3d(0, 0, 0)" },
            { opacity: 0, transform: "translate3d(14px, 0, 0)" },
          ],
      duration: reduced ? 1 : motionTokens.durationFast,
      easing: motionTokens.curveAccelerateMid,
    },
  };
});

export const DockSlideUp = createPresenceComponent(() => {
  const reduced = isReducedMotionActive();
  return {
    enter: {
      keyframes: reduced
        ? [{ opacity: 1 }, { opacity: 1 }]
        : [
            { opacity: 0, transform: "translate3d(0, 14px, 0)" },
            { opacity: 1, transform: "translate3d(0, 0, 0)" },
          ],
      duration: reduced ? 1 : motionTokens.durationNormal,
      easing: motionTokens.curveDecelerateMid,
    },
    exit: {
      keyframes: reduced
        ? [{ opacity: 0 }, { opacity: 0 }]
        : [
            { opacity: 1, transform: "translate3d(0, 0, 0)" },
            { opacity: 0, transform: "translate3d(0, 12px, 0)" },
          ],
      duration: reduced ? 1 : motionTokens.durationFast,
      easing: motionTokens.curveAccelerateMid,
    },
  };
});

export const HudPop = createPresenceComponent(() => {
  const reduced = isReducedMotionActive();
  return {
    enter: {
      keyframes: reduced
        ? [{ opacity: 1 }, { opacity: 1 }]
        : [
            { opacity: 0, transform: "scale(0.98) translate3d(0, -4px, 0)" },
            { opacity: 1, transform: "scale(1) translate3d(0, 0, 0)" },
          ],
      duration: reduced ? 1 : 150,
      easing: motionTokens.curveDecelerateMid,
    },
    exit: {
      keyframes: reduced
        ? [{ opacity: 0 }, { opacity: 0 }]
        : [
            { opacity: 1, transform: "scale(1) translate3d(0, 0, 0)" },
            { opacity: 0, transform: "scale(0.98) translate3d(0, -3px, 0)" },
          ],
      duration: reduced ? 1 : 100,
      easing: motionTokens.curveAccelerateMid,
    },
  };
});

/** Anchor-aware upward popover (for bottom-anchored drawers like Cutaway so motion rises cleanly from its trigger!). */
export const HudPopUp = createPresenceComponent(() => {
  const reduced = isReducedMotionActive();
  return {
    enter: {
      keyframes: reduced
        ? [{ opacity: 1 }, { opacity: 1 }]
        : [
            { opacity: 0, transform: "scale(0.98) translate3d(0, 6px, 0)" },
            { opacity: 1, transform: "scale(1) translate3d(0, 0, 0)" },
          ],
      duration: reduced ? 1 : 150,
      easing: motionTokens.curveDecelerateMid,
    },
    exit: {
      keyframes: reduced
        ? [{ opacity: 0 }, { opacity: 0 }]
        : [
            { opacity: 1, transform: "scale(1) translate3d(0, 0, 0)" },
            { opacity: 0, transform: "scale(0.98) translate3d(0, 4px, 0)" },
          ],
      duration: reduced ? 1 : 100,
      easing: motionTokens.curveAccelerateMid,
    },
  };
});
