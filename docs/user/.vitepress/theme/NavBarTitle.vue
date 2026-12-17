<script setup lang="ts">
import { withBase } from 'vitepress'
</script>

<template>
  <div class="VPNavBarTitle has-sidebar">
    <div class="tl-navbar-title">
      <a class="tl-wordmark" href="https://tuneloop.io">
        tuneloop<span class="tl-dot">.</span>
      </a>
      <span class="tl-sep" aria-hidden="true">/</span>
      <a class="tl-docs-home" :href="withBase('/')">
        docs
      </a>
    </div>
  </div>
</template>
