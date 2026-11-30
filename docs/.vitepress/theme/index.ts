import DefaultTheme from "vitepress/theme";
import ComingSoon from "./ComingSoon.vue";
import StatusBadge from "./StatusBadge.vue";
import LatestRelease from "./LatestRelease.vue";
import Layout from "./Layout.vue";
import "./custom.css";
import "./rtl.css";

export default {
  extends: DefaultTheme,
  Layout,
  enhanceApp({ app }) {
    app.component("ComingSoon", ComingSoon);
    app.component("StatusBadge", StatusBadge);
    app.component("LatestRelease", LatestRelease);
  },
};
