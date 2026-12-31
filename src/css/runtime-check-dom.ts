/**
 * Browser-side DOM inspection script for runtime layout checks.
 * Must stay completely self-contained: Playwright serializes this function
 * and evaluates it in the page, so it cannot reference module-scope values.
 */
export function collectRuntimeIssues(
  viewportName: string
): Array<Record<string, string>> {
  type AnyElement = any;
  type AnyStyle = any;

  const result: Array<Record<string, string>> = [];
  const seen = new Set<string>();
  const browserGlobal = globalThis as any;
  const document = browserGlobal.document;
  if (!document) return result;
  const view = document.defaultView;

  const push = (
    type: string,
    selector: string,
    details: string
  ): void => {
    const key = `${type}|${selector}`;
    if ([seen.has(key), result.length >= 200].some(Boolean)) return;
    seen.add(key);
    result.push({ viewport: viewportName, type, selector, details });
  };

  const selectorFor = (element: AnyElement): string => {
    if (element.id) return `#${element.id}`;
    const classes = Array.from(element.classList ?? []).slice(0, 3).join(".");
    return classes
      ? `${element.tagName.toLowerCase()}.${classes}`
      : element.tagName.toLowerCase();
  };

  const isHiddenUtility = (element: AnyElement): boolean =>
    /(^|[\s:])(sr-only|visually-hidden|visuallyhidden|screen-reader-only|screen-reader-text|invisible)(\s|$)/i.test(
      String(element.className ?? "")
    );

  const isVisuallyHidden = (rect: AnyElement, style: AnyStyle): boolean => {
    const clippedBox = [
      rect.width <= 1,
      rect.height <= 1,
      /hidden|clip/.test(style.overflow),
    ].every(Boolean);
    const offscreen = [
      Number.parseFloat(style.left) <= -999,
      Number.parseFloat(style.top) <= -999,
    ].some(Boolean);
    return [
      clippedBox,
      style.clip === "rect(0px, 0px, 0px, 0px)",
      style.clipPath === "inset(50%)",
      style.position === "absolute" && offscreen,
    ].some(Boolean);
  };

  const ignoredTags = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "TEMPLATE",
    "BR",
    "WBR",
    "IMG",
    "VIDEO",
    "CANVAS",
    "IFRAME",
  ]);
  const interactiveTags = new Set([
    "A",
    "BUTTON",
    "INPUT",
    "SELECT",
    "TEXTAREA",
    "SUMMARY",
  ]);
  const interactiveRoles = new Set([
    "button",
    "link",
    "checkbox",
    "radio",
    "switch",
    "tab",
    "menuitem",
  ]);

  const documentElement = document.documentElement;
  const layoutViewportWidth =
    documentElement.clientWidth || view.innerWidth;
  if (documentElement.scrollWidth > layoutViewportWidth + 1) {
    push(
      "DOCUMENT_HORIZONTAL_OVERFLOW",
      "html",
      `scrollWidth (${documentElement.scrollWidth}px) exceeds viewport (${layoutViewportWidth}px).`
    );
  }

  for (const element of Array.from(
    document.querySelectorAll("body *")
  ) as AnyElement[]) {
    const skipElement = [
      !(element instanceof view.HTMLElement),
      element instanceof view.SVGElement,
      Boolean(element.closest?.("svg")),
      ignoredTags.has(element.tagName),
    ].some(Boolean);
    if (skipElement) continue;

    if (
      [element.hidden, element.getAttribute("aria-hidden") === "true"].some(Boolean)
    ) {
      continue;
    }

    const style = view.getComputedStyle(element);
    const hiddenStyle = [
      ["none", "contents"].includes(style.display),
      ["hidden", "collapse"].includes(style.visibility),
      style.opacity === "0",
      style.contentVisibility === "hidden",
      style.pointerEvents === "none",
    ].some(Boolean);
    if (hiddenStyle) continue;

    const offLayout = [
      element.offsetParent === null,
      !["fixed", "sticky"].includes(style.position),
    ].every(Boolean);
    if (offLayout) continue;

    const rect = element.getBoundingClientRect();
    if (
      [isHiddenUtility(element), isVisuallyHidden(rect, style)].some(Boolean)
    ) {
      continue;
    }

    const selector = selectorFor(element);

    const horizontalOverflow = [
      style.display !== "inline",
      element.clientWidth > 0,
      element.scrollWidth > element.clientWidth + 2,
      style.overflowX === "visible",
      style.textOverflow !== "ellipsis",
    ].every(Boolean);
    if (horizontalOverflow) {
      push(
        "ELEMENT_HORIZONTAL_OVERFLOW",
        selector,
        `Content width (${element.scrollWidth}px) overflows container (${element.clientWidth}px) with overflow-x: ${style.overflowX}.`
      );
    }

    const clippedText = [
      element.childElementCount === 0,
      String(element.textContent ?? "").trim().length > 0,
      element.clientHeight > 0,
      element.scrollHeight > element.clientHeight + 3,
      style.overflowY === "hidden",
      style.webkitLineClamp === "none",
    ].every(Boolean);
    if (clippedText) {
      push(
        "CLIPPED_TEXT",
        selector,
        `Vertical clipping detected: scrollHeight (${element.scrollHeight}px) > clientHeight (${element.clientHeight}px).`
      );
    }

    const role = element.getAttribute("role");
    const interactive =
      interactiveTags.has(element.tagName) ||
      interactiveRoles.has(role ?? "");
    if ([!interactive, element.disabled].some(Boolean)) continue;

    if ([rect.width === 0, rect.height === 0].some(Boolean)) {
      push(
        "COLLAPSED_INTERACTIVE_ELEMENT",
        selector,
        `Visible interactive control collapsed to ${Math.round(rect.width)}x${Math.round(rect.height)}px.`
      );
      continue;
    }

    const withinViewport = [
      rect.top >= 0,
      rect.left >= 0,
      rect.bottom <= view.innerHeight,
      rect.right <= view.innerWidth,
    ].every(Boolean);
    if (withinViewport) {
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const topElement = document.elementFromPoint(centerX, centerY);
      if (topElement) {
        if (!element.contains(topElement) && !topElement.contains(element)) {
          push(
            "OBSCURED_INTERACTIVE_ELEMENT",
            selector,
            `Control center (${Math.round(centerX)},${Math.round(centerY)}) is covered by '${selectorFor(topElement)}'.`
          );
        }
      }
    }
  }

  return result;
}
