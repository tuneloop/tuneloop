<script setup lang="ts">
import { withBase } from 'vitepress'
</script>

<template>
  <div class="VPNavBarTitle has-sidebar">
    <div class="tl-navbar-title">
      <!-- The docs share tuneloop.io's origin, so without a target VitePress's
           router takes the click and looks for a docs page at `/`. -->
      <a class="tl-wordmark" href="https://tuneloop.io" target="_self">
        tuneloop<span class="tl-dot">.</span>
      </a>
      <span class="tl-sep" aria-hidden="true">/</span>
      <a class="tl-docs-home" :href="withBase('/')">
        docs
      </a>
    </div>
  </div>
</template>
