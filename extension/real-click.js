"use strict";
// For controls that give Claude more access: only a real pointer press counts.
// Keyboard activation and script-made events are ignored, so that Claude's real
// keyboard tools cannot use them, and the control starts disabled for 700 ms.
function onRealClick(button, action) {
  let pressed = false;
  button.disabled = true;
  setTimeout(() => { button.disabled = false; }, 700);
  button.addEventListener("pointerdown", (e) => {
    pressed = e.isTrusted && e.button === 0 && ["mouse", "touch", "pen"].includes(e.pointerType);
  });
  button.addEventListener("click", (e) => {
    e.preventDefault();
    const real = pressed && e.isTrusted && e.detail > 0;
    pressed = false;
    if (real && !button.disabled) action();
  });
}
