<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useData, withBase } from 'vitepress'
import type { ConsentMessages } from './consent-messages'

defineProps<{ messages: ConsentMessages }>()
type Choice = 'essential' | 'analytics'
const storageKey = 'triggerfish-consent-v1'
const { localeIndex } = useData()
const policyBase = computed(() => withBase(localeIndex.value === 'root' ? '/' : '/' + localeIndex.value + '/'))
const ready = ref(false)
const choice = ref<Choice | null>(null)
const analytics = ref(false)
const dialog = ref<HTMLDialogElement>()
let beaconStarted = false

function applyChoice(value: Choice | null) {
  choice.value = value
  if (value === 'analytics') {
    if (beaconStarted || !import.meta.env.PROD || location.pathname.startsWith('/admin/')) return
    beaconStarted = true
    const script = document.createElement('script')
    script.src = 'https://static.cloudflareinsights.com/beacon.min.js'
    script.dataset.cfBeacon = JSON.stringify({ token: '57b92f80b76a4bbab40b46e7ca0019dd' })
    document.head.appendChild(script)
  } else if (beaconStarted) {
    // The beacon registers document-wide listeners, including a final report on unload.
    // Block that report, then discard the listeners with the old document.
    const policy = document.createElement('meta')
    policy.httpEquiv = 'Content-Security-Policy'
    policy.content = "connect-src 'none'"
    document.head.appendChild(policy)
    location.reload()
  }
}

function readChoice() {
  try {
    const value = localStorage.getItem(storageKey)
    applyChoice(value === 'essential' || value === 'analytics' ? value : null)
  } catch {
    // When browser storage is unavailable, keep the choice for this page only.
  }
}

function save(value: Choice) {
  try {
    localStorage.setItem(storageKey, value)
  } catch {
    // This choice still applies to the current document.
  }
  dialog.value?.close()
  applyChoice(value)
}

function syncTabs(event: StorageEvent) {
  if (event.key === storageKey || event.key === null) {
    readChoice()
    analytics.value = choice.value === 'analytics'
  }
}

function restorePage(event: PageTransitionEvent) {
  if (event.persisted) readChoice()
}

function openPreferences() {
  analytics.value = choice.value === 'analytics'
  dialog.value?.showModal()
}
defineExpose({ openPreferences })

onMounted(() => {
  readChoice()
  ready.value = true
  window.addEventListener('storage', syncTabs)
  window.addEventListener('pageshow', restorePage)
})
onUnmounted(() => {
  window.removeEventListener('storage', syncTabs)
  window.removeEventListener('pageshow', restorePage)
})
</script>

<template>
  <template v-if="ready">
    <button class="settings-link" @click="openPreferences">{{ messages.preferences }}</button>
    <section v-if="choice === null" class="consent-panel banner" :aria-label="messages.preferences">
      <div>
        <p>{{ messages.notice }}</p>
        <a :href="policyBase + 'cookie-policy'">{{ messages.cookies }}</a>
        · <a :href="policyBase + 'privacy-policy'">{{ messages.privacy }}</a>
      </div>
      <div class="actions">
        <button class="secondary" @click="openPreferences">{{ messages.preferences }}</button>
        <button @click="save('essential')">{{ messages.decline }}</button>
        <button @click="save('analytics')">{{ messages.accept }}</button>
      </div>
    </section>
    <dialog ref="dialog" class="consent-panel preferences" aria-labelledby="consent-title" aria-describedby="consent-notice">
      <h2 id="consent-title">{{ messages.preferences }}</h2>
      <p id="consent-notice">{{ messages.notice }}</p>
      <label><input type="checkbox" checked disabled /> {{ messages.essential }}</label>
      <label><input v-model="analytics" type="checkbox" /> Cloudflare Web Analytics</label>
      <div class="actions">
        <button class="secondary" @click="dialog?.close()">{{ messages.cancel }}</button>
        <button @click="save(analytics ? 'analytics' : 'essential')">{{ messages.save }}</button>
      </div>
    </dialog>
  </template>
</template>

<style scoped>
.settings-link {
  align-self: center;
  margin: 1rem;
  color: var(--vp-c-text-2);
  font-size: 0.875rem;
  text-decoration: underline;
}
.consent-panel {
  box-sizing: border-box;
  background: white;
  color: #171717;
  color-scheme: light;
  text-align: start;
  border-radius: 6px;
  padding: clamp(1rem, 2vw, 2rem);
  box-shadow: 0 4px 24px #0004;
  font-size: 0.9375rem;
  line-height: 1.5;
}
.banner {
  position: fixed;
  z-index: 100;
  inset-inline: 1rem;
  bottom: max(1rem, env(safe-area-inset-bottom));
  margin-inline: auto;
  width: fit-content;
  max-width: 88rem;
  max-height: 80vh;
  overflow: auto;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 1rem 2rem;
}
.banner > div:first-child { flex: 1 1 27rem; }
.banner a { text-decoration: underline; }
.actions { display: flex; gap: 0.65rem; flex-wrap: wrap; }
.actions button {
  flex: 1 0 auto;
  min-height: 44px;
  padding: 0.5rem 1rem;
  border: 1px solid #171717;
  border-radius: 3px;
  background: #171717;
  color: white;
  font-weight: 600;
}
.actions .secondary { background: white; color: #171717; }
.consent-panel :focus-visible { outline: 3px solid #167344; outline-offset: 2px; }
.preferences {
  position: fixed;
  inset: 0;
  margin: auto;
  width: min(30rem, calc(100% - 2rem));
  max-height: 85vh;
  overflow: auto;
}
.preferences::backdrop { background: #0009; }
.preferences h2 { font-weight: 650; font-size: 1.25rem; margin-bottom: 0.5rem; }
.preferences label { display: flex; align-items: center; gap: 0.65rem; padding-block: 0.5rem; }
.preferences input { appearance: auto; width: 1.1rem; height: 1.1rem; }
.preferences .actions { margin-top: 1rem; }
@media (max-width: 720px) {
  .banner .actions { width: 100%; }
}
</style>
