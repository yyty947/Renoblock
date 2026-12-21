import { createPresenceComponent, motionTokens } from "@fluentui/react-motion";

/**
 * Fluent 2 Motion primitives built directly on `@fluentui/react-motion`:
 * Smooth decelerate entrance & crisp accelerate exit, automatically respecting
 * reduced-motion preferences via Fluent's `reducedMotion` atom.
 */

export const PanelSlideRight = createPresenceComponent({
  enter: {
    keyframes: [
      { opacity: 0, transform: "translate3d(20px, 0, 0)" },
      { opacity: 1, transform: "translate3d(0, 0, 0)" },
    ],
    duration: motionTokens.durationNormal,
    easing: motionTokens.curveDecelerateMid,
  },
  exit: {
    keyframes: [
      { opacity: 1, transform: "translate3d(0, 0, 0)" },
      { opacity: 0, transform: "translate3d(16px, 0, 0)" },
    ],
    duration: motionTokens.durationFast,
    easing: motionTokens.curveAccelerateMid,
  },
});

export const DockSlideUp = createPresenceComponent({
  enter: {
    keyframes: [
      { opacity: 0, transform: "translate3d(0, 18px, 0)" },
      { opacity: 1, transform: "translate3d(0, 0, 0)" },
    ],
    duration: motionTokens.durationNormal,
    easing: motionTokens.curveDecelerateMid,
  },
  exit: {
    keyframes: [
      { opacity: 1, transform: "translate3d(0, 0, 0)" },
      { opacity: 0, transform: "translate3d(0, 14px, 0)" },
    ],
    duration: motionTokens.durationFast,
    easing: motionTokens.curveAccelerateMid,
  },
});

export const HudPop = createPresenceComponent({
  enter: {
    keyframes: [
      { opacity: 0, transform: "scale(0.96) translate3d(0, -4px, 0)" },
      { opacity: 1, transform: "scale(1) translate3d(0, 0, 0)" },
    ],
    duration: motionTokens.durationFast,
    easing: motionTokens.curveDecelerateMid,
  },
  exit: {
    keyframes: [
      { opacity: 1, transform: "scale(1) translate3d(0, 0, 0)" },
      { opacity: 0, transform: "scale(0.97) translate3d(0, -3px, 0)" },
    ],
    duration: motionTokens.durationUltraFast,
    easing: motionTokens.curveAccelerateMid,
  },
});
