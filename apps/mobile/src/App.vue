<script setup lang="ts">
import ToastHost from "../../web/src/notifications/ToastHost.vue";
</script>

<template>
  <div class="mobile-frame">
    <ToastHost />
    <div class="mobile-body">
      <RouterView />
    </div>
  </div>
</template>
