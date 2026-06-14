self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("notificationclick", (event) => {
  const targetUrl = String(event.notification?.data?.url || "/");
  event.notification?.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      const targetPathname = new URL(targetUrl, self.location.origin).pathname;
      const existingClient = clients.find((client) => {
        try {
          return new URL(client.url).pathname === targetPathname;
        } catch {
          return false;
        }
      });
      if (existingClient) {
        return existingClient.focus();
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});
