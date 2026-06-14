(function initSiteReports() {
  const widget = document.getElementById("report-widget");
  if (!widget) {
    return;
  }

  const submitUrl = String(widget.dataset.reportSubmitUrl || "").trim();
  if (!submitUrl) {
    return;
  }

  const toggle = document.getElementById("report-widget-toggle");
  const panel = document.getElementById("report-widget-panel");
  const form = document.getElementById("report-widget-form");
  const typeInput = document.getElementById("report-widget-type");
  const titleInput = document.getElementById("report-widget-title-input");
  const messageInput = document.getElementById("report-widget-message");
  const submitButton = document.getElementById("report-widget-submit");
  const statusNode = document.getElementById("report-widget-status");

  if (!toggle || !panel || !form || !typeInput || !titleInput || !messageInput || !submitButton || !statusNode) {
    return;
  }

  let submitting = false;

  const setOpen = (open) => {
    panel.hidden = !open;
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
    widget.classList.toggle("is-open", open);
    if (open) {
      window.setTimeout(() => titleInput.focus(), 0);
    }
  };

  const setStatus = (message, tone) => {
    if (!message) {
      statusNode.hidden = true;
      statusNode.textContent = "";
      statusNode.className = "notice";
      return;
    }
    statusNode.hidden = false;
    statusNode.textContent = message;
    statusNode.className = `notice ${tone || "warning"}`;
  };

  const setSubmitting = (value) => {
    submitting = value;
    submitButton.disabled = value;
    typeInput.disabled = value;
    titleInput.disabled = value;
    messageInput.disabled = value;
    toggle.disabled = value;
  };

  toggle.addEventListener("click", () => {
    setStatus("", "");
    setOpen(panel.hidden);
  });

  widget.querySelectorAll("[data-report-close='1']").forEach((node) => {
    node.addEventListener("click", () => {
      if (submitting) {
        return;
      }
      setOpen(false);
    });
  });

  document.addEventListener("click", (event) => {
    if (panel.hidden || widget.contains(event.target)) {
      return;
    }
    setOpen(false);
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.hidden && !submitting) {
      setOpen(false);
    }
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submitting) {
      return;
    }

    const title = String(titleInput.value || "").trim();
    const message = String(messageInput.value || "").trim();
    if (!title) {
      setStatus("Please provide a short board title.", "warning");
      titleInput.focus();
      return;
    }
    if (!message) {
      setStatus("Please describe the request, issue, or bug.", "warning");
      messageInput.focus();
      return;
    }

    setSubmitting(true);
    setStatus("Submitting report…", "warning");

    try {
      const response = await fetch(submitUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "fetch",
        },
        body: JSON.stringify({
          reportType: String(typeInput.value || "request"),
          title,
          message,
          sourcePath: `${window.location.pathname || "/"}${window.location.search || ""}`,
          pageTitle: document.title || "",
        }),
      });

      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload?.ok) {
        throw new Error(payload?.error || "Report submission failed.");
      }

      setStatus(
        `Created ${payload.identifier || `task #${payload.taskId || "?"}`}.`,
        "success"
      );
      form.reset();
      typeInput.value = "request";
      window.setTimeout(() => {
        setOpen(false);
        setStatus("", "");
      }, 1200);
    } catch (error) {
      setStatus(error?.message || "Report submission failed.", "danger");
    } finally {
      setSubmitting(false);
    }
  });
})();
