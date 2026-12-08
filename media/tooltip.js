// Tooltips for the History, diff and merge pages. A native `title` tooltip in a webview is drawn by the operating system,
// and on macOS it shows late, not at all while another app is in front, and not again after a click. A page therefore
// puts each element's tooltip text in `data-tooltip`, and this script shows it in one element styled like VS Code's
// hover, the same on every platform: after the hover delay under the pointer, or on keyboard focus. Screen readers hear
// the text as each element's `aria-description`, as they heard its `title`.
(function () {
  "use strict";

  /** About VS Code's hover delay. */
  const SHOW_DELAY_MS = 500;
  /** The space between the tooltip and its element, and the least kept from the panel's edges. */
  const GAP_PX = 4;
  /** The tooltip element's id and class. */
  const TOOLTIP_NAME = "webview-tooltip";
  const TOOLTIP_SELECTOR = "[data-tooltip]";
  const ELEMENT_NODE = 1;

  const tooltip = document.createElement("div");
  tooltip.id = TOOLTIP_NAME;
  tooltip.className = TOOLTIP_NAME;
  tooltip.setAttribute("role", "tooltip");
  tooltip.hidden = true;
  document.body.append(tooltip);

  /** The element whose text the tooltip shows, or will once the delay ends. */
  let target = null;
  /** Whether the pointer ("pointer") or keyboard focus ("focus") chose `target`. */
  let source = null;
  let showTimer = null;
  /**
   * Pressed, clicked or typed in: its tooltip stays hidden until the pointer moves to another element, or, for a focused
   * element, until the focus leaves it. The update a press causes may re-render the element; see `isDismissed`.
   */
  let dismissed = null;

  // Disabled buttons receive no mouse events, but the pointer is hit-tested at document level wherever it moves.
  document.addEventListener("pointermove", (event) => {
    // A drag, e.g. of the overview ruler (whose pointer capture hit-testing ignores) or a selection, shows no tooltips.
    const isDragging = event.buttons > 0;
    if (isDragging) {
      if (source === "pointer") {
        hide();
      }
      return;
    }
    const hovered = tooltipTargetOf(document.elementFromPoint(event.clientX, event.clientY));
    if (!isDismissed(hovered)) {
      dismissed = null;
    }
    if (hovered && hovered !== dismissed) {
      arm(hovered, "pointer");
      return;
    }
    if (source === "pointer") {
      hide();
    }
  });

  document.addEventListener("pointerout", (event) => {
    const isLeavingPanel = event.relatedTarget === null;
    if (isLeavingPanel) {
      hide();
    }
  });

  document.addEventListener("pointerdown", (event) => dismiss(tooltipTargetOf(event.target)));
  document.addEventListener("click", () => dismiss(target), true);
  document.addEventListener("keydown", () => dismiss(target), true);
  document.addEventListener("wheel", hide, { capture: true, passive: true });
  // Scroll events do not bubble; a capturing listener hears every pane's.
  document.addEventListener("scroll", followScroll, true);
  window.addEventListener("blur", hide);

  document.addEventListener("focusin", (event) => {
    const element = event.target;
    const isKeyboardFocus = !isDismissed(element) && element.matches(":focus-visible");
    if (isKeyboardFocus && element.matches(TOOLTIP_SELECTOR)) {
      arm(element, "focus");
    }
  });

  document.addEventListener("focusout", (event) => {
    if (event.target === dismissed) {
      dismissed = null;
    }
    if (source === "focus" && event.target === target) {
      hide();
    }
  });

  // Updates replace regions and the branch list replaces its options: a removed element takes its tooltip with it.
  new MutationObserver((records) => {
    records.forEach(describeChanged);
    syncTarget();
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-tooltip"] });
  describeTree(document.body);

  function tooltipTargetOf(element) {
    return element ? element.closest(TOOLTIP_SELECTOR) : null;
  }

  function arm(element, armedBy) {
    if (element === target) {
      return;
    }
    hide();
    target = element;
    source = armedBy;
    tooltip.textContent = element.dataset.tooltip;
    showTimer = setTimeout(show, SHOW_DELAY_MS);
  }

  function show() {
    showTimer = null;
    tooltip.hidden = false;
    place(target.getBoundingClientRect());
  }

  function hide() {
    clearTimeout(showTimer);
    showTimer = null;
    target = null;
    source = null;
    tooltip.hidden = true;
  }

  function dismiss(element) {
    if (element) {
      dismissed = element;
    }
    hide();
  }

  /**
   * Whether `element` is the dismissed one. An update re-renders a pressed control as a new element with the same id,
   * under the pointer or, through `restoreFocus`, with the focus; the new element stays dismissed in its place.
   */
  function isDismissed(element) {
    const isReplacement = element !== null && dismissed !== null && !dismissed.isConnected && element.id !== "" && element.id === dismissed.id;
    if (isReplacement) {
      dismissed = element;
    }
    return element !== null && element === dismissed;
  }

  /** A pointer tooltip hides as its pane scrolls; a focus tooltip stays with its element, as the focus does. */
  function followScroll() {
    if (source !== "focus") {
      hide();
      return;
    }
    if (!tooltip.hidden) {
      place(target.getBoundingClientRect());
    }
  }

  function describeChanged(record) {
    if (record.type === "attributes") {
      describe(record.target);
      return;
    }
    for (const node of record.addedNodes) {
      if (node.nodeType === ELEMENT_NODE) {
        describeTree(node);
      }
    }
  }

  function describeTree(root) {
    if (root.matches(TOOLTIP_SELECTOR)) {
      describe(root);
    }
    root.querySelectorAll(TOOLTIP_SELECTOR).forEach(describe);
  }

  /** The tooltip text as `aria-description`, as a `title` gave it, unless the element's label already says it. */
  function describe(element) {
    const text = element.dataset.tooltip;
    if (text === undefined || element.getAttribute("aria-label") === text) {
      element.removeAttribute("aria-description");
    } else {
      element.setAttribute("aria-description", text);
    }
  }

  /** Hides the tooltip of a removed element, so none is left behind or shown late; shows changed text at once. */
  function syncTarget() {
    if (!target) {
      return;
    }
    const text = target.isConnected ? target.dataset.tooltip : undefined;
    if (text === undefined) {
      hide();
      return;
    }
    if (tooltip.textContent === text) {
      return;
    }
    tooltip.textContent = text;
    if (!tooltip.hidden) {
      place(target.getBoundingClientRect());
    }
  }

  /** Below the element, or above it without room below; left-aligned with it; always inside the panel. */
  function place(anchor) {
    // Measured at the left edge, so the panel's right edge does not narrow it.
    tooltip.style.left = "0px";
    const size = tooltip.getBoundingClientRect();
    const maxLeft = window.innerWidth - GAP_PX - size.width;
    const left = Math.max(GAP_PX, Math.min(anchor.left, maxLeft));
    const below = anchor.bottom + GAP_PX;
    const isRoomBelow = below + size.height <= window.innerHeight - GAP_PX;
    const top = isRoomBelow ? below : Math.max(GAP_PX, anchor.top - GAP_PX - size.height);
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
  }
})();
