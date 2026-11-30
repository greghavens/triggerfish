<script setup lang="ts">
import { computed, ref } from 'vue'
import { useData } from 'vitepress'
import DefaultTheme from 'vitepress/theme'
import BlogPost from './BlogPost.vue'
import CookieConsent from './CookieConsent.vue'
import { consentMessages } from './consent-messages'

const { lang, page } = useData()
const messages = computed(() => consentMessages(lang.value))
const isCookiePolicy = computed(() => page.value.relativePath.split('/').pop() === 'cookie-policy.md')
const consent = ref<InstanceType<typeof CookieConsent>>()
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
