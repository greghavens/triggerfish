import { mount } from "svelte";
import App from "./App.svelte";
import { connect, onTopic } from "./lib/stores/websocket.svelte.js";
import { resolveScreenFromHash } from "./lib/stores/nav.svelte.js";
import { isNativeApp, showNativeNotification } from "./lib/tauri.js";
import { startMeshInspectionRenderer } from "./screens/Chat/Canvas/mesh_inspection.js";
import "./app.css";

if (location.href === "about:blank" && document.querySelector('meta[name="tidepool-mesh-inspection"]')) {
  startMeshInspectionRenderer();
} else {
  // Resolve initial screen from URL hash and keep it in sync.
  resolveScreenFromHash();
  window.addEventListener("hashchange", resolveScreenFromHash);
  mount(App, { target: document.getElementById("app")! });

  if (isNativeApp()) {
    onTopic("notification", (msg) => {
      const title = (msg.title as string) ?? "Triggerfish";
      const body = (msg.body as string) ?? "";
      showNativeNotification(title, body);
    });
  }

  connect();
}
