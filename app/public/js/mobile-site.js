(() => {
  const body = document.body;
  if (!body) {
    return;
  }

  const siteBase = String(body.dataset.siteBase || window.__SITE_BASE__ || "").trim();

  const isLocalAbsolute = (value) =>
    typeof value === "string" &&
    value.startsWith("/") &&
    !value.startsWith("//") &&
    !value.startsWith(`${siteBase}/`) &&
    value !== siteBase;

  const prefixPath = (value) => {
    const text = String(value || "");
    if (!siteBase || !isLocalAbsolute(text)) {
      return text;
    }
    return `${siteBase}${text}`;
  };

  window.__sitePath = prefixPath;

  const rewriteElement = (element) => {
    if (!(element instanceof Element)) {
      return;
    }

    if (element.matches("a[href]")) {
      const href = element.getAttribute("href");
      if (isLocalAbsolute(href)) {
        element.setAttribute("href", prefixPath(href));
      }
    }

    if (element.matches("form[action]")) {
      const action = element.getAttribute("action");
      if (isLocalAbsolute(action)) {
        element.setAttribute("action", prefixPath(action));
      }
    }

    if (element.matches("img[src], video[src], source[src]")) {
      const src = element.getAttribute("src");
      if (isLocalAbsolute(src)) {
        element.setAttribute("src", prefixPath(src));
      }
    }

    element
      .querySelectorAll?.("a[href], form[action], img[src], video[src], source[src]")
      .forEach(rewriteElement);
  };

  rewriteElement(document.documentElement);

  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    if (typeof input === "string") {
      return nativeFetch(prefixPath(input), init);
    }

    if (input instanceof URL) {
      const next = new URL(input.toString());
      if (next.origin === window.location.origin) {
        next.pathname = prefixPath(next.pathname);
      }
      return nativeFetch(next, init);
    }

    if (input instanceof Request) {
      const requestUrl = new URL(input.url, window.location.origin);
      if (requestUrl.origin === window.location.origin) {
        const patched = `${prefixPath(requestUrl.pathname)}${requestUrl.search}`;
        if (patched !== `${requestUrl.pathname}${requestUrl.search}`) {
          return nativeFetch(new Request(`${requestUrl.origin}${patched}`, input), init);
        }
      }
    }

    return nativeFetch(input, init);
  };

  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type === "attributes" && mutation.target instanceof Element) {
        rewriteElement(mutation.target);
      }
      mutation.addedNodes.forEach((node) => rewriteElement(node));
    }
  });

  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["href", "action", "src"],
  });

  const navSheet = document.getElementById("mobile-nav-sheet");
  const navPanel = navSheet?.querySelector(".mobile-nav-panel") || null;
  const openButton = document.querySelector("[data-mobile-menu-open='1']");
  const closeTargets = document.querySelectorAll("[data-mobile-menu-close='1']");

  const setMenuOpen = (open) => {
    if (!navSheet) {
      return;
    }
    navSheet.hidden = !open;
    body.classList.toggle("mobile-menu-open", open);
    body.style.overflow = open ? "hidden" : "";

    if (open) {
      window.setTimeout(() => {
        const firstFocusable = navPanel?.querySelector(
          "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])"
        );
        firstFocusable?.focus?.({ preventScroll: true });
      }, 20);
    } else {
      openButton?.focus?.({ preventScroll: true });
    }
  };

  openButton?.addEventListener("click", () => setMenuOpen(true));
  closeTargets.forEach((node) => {
    node.addEventListener("click", () => setMenuOpen(false));
  });

  navSheet?.querySelectorAll("a[href]").forEach((link) => {
    link.addEventListener("click", () => setMenuOpen(false));
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && navSheet && !navSheet.hidden) {
      setMenuOpen(false);
    }
  });

  const applyNarrowClass = () => {
    body.classList.toggle("is-mobile-narrow", window.innerWidth <= 420);
  };

  applyNarrowClass();
  window.addEventListener("resize", () => {
    applyNarrowClass();
    if (window.innerWidth >= 900 && navSheet && !navSheet.hidden) {
      setMenuOpen(false);
    }
  });
})();
