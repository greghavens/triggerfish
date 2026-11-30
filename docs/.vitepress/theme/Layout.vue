<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useData, useRouter } from 'vitepress'
import DefaultTheme from 'vitepress/theme'
import BlogPost from './BlogPost.vue'
import CookieConsent from './CookieConsent.vue'
import { consentMessages } from './consent-messages'

const { lang, page, frontmatter } = useData()
const router = useRouter()
const messages = computed(() => consentMessages(lang.value))
const isCookiePolicy = computed(() => page.value.relativePath.split('/').pop() === 'cookie-policy.md')
const consent = ref<InstanceType<typeof CookieConsent>>()

onMounted(() => {
  if (frontmatter.value.layout === 'home') {
    // VitePress resets scroll on hydration, including Back without a cached document.
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
    const returnY = history.state?.policyReturnY
    if (navigation?.type === 'back_forward' && typeof returnY === 'number') {
      window.scrollTo({ top: returnY, behavior: 'instant' })
    }
  }

  router.onBeforeRouteChange = href => {
    if (frontmatter.value.layout !== 'home') return
    const url = new URL(href, location.href)
    if (url.origin !== location.origin || url.hash ||
        !/\/(?:privacy-policy|terms-of-service|cookie-policy)(?:\.html)?$/.test(url.pathname)) return

    history.replaceState({ ...history.state, policyReturnY: window.scrollY }, '')
    location.assign(url.href)
    return false
  }
})
</script>

<template>
  <DefaultTheme.Layout>
    <template #doc-before>
      <BlogPost />
      <button v-if="isCookiePolicy && consent" class="cookie-policy-control" @click="consent.openPreferences()">
        {{ messages.preferences }}
      </button>
    </template>
    <template #layout-bottom>
      <CookieConsent ref="consent" :messages="messages" />
    </template>
  </DefaultTheme.Layout>
</template>

<style scoped>
.cookie-policy-control { color: var(--vp-c-brand-1); text-decoration: underline; margin-bottom: 1rem; }
</style>
