"use client";

// Platform-owned. Keep the native disclosure usable before hydration and without JS.
import { useEffect, useRef, type ReactNode } from "react";

export function ShipsiteHeaderMenu({ className, children }: {
  className: "ss-header-menu" | "ss-header-group";
  children: ReactNode;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const doc = menu.ownerDocument;
    function dismiss(event: Event) {
      if (menu?.open && !event.composedPath().includes(menu)) menu.open = false;
    }
    // A container query can swap the two menus without resizing the window.
    // Forget the open state of the one that left the layout, without moving focus.
    const visibility = new ResizeObserver(() => {
      if (menu.open && !menu.getClientRects().length) menu.open = false;
    });
    visibility.observe(menu);
    doc.addEventListener("pointerdown", dismiss, true);
    doc.addEventListener("focusin", dismiss, true);
    return () => {
      visibility.disconnect();
      doc.removeEventListener("pointerdown", dismiss, true);
      doc.removeEventListener("focusin", dismiss, true);
    };
  }, []);
  return (
    <details ref={ref} className={className} onKeyDown={(event) => {
      const menu = event.currentTarget;
      if (event.key !== "Escape" || event.defaultPrevented || !menu.open) return;
      event.preventDefault();
      menu.open = false;
      menu.querySelector("summary")?.focus({ preventScroll: true });
    }}>
      {children}
    </details>
  );
}
