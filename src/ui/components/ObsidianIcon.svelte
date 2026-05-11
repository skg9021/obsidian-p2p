<script lang="ts">
  import { setIcon } from "obsidian";

  // Accept the icon name, and allow passing custom classes
  // (like "svg-icon" or "clickable-icon")
  export let iconId: string;
  export let className: string = "";

  let container: HTMLElement;

  $: if (container && iconId) {
    container.innerHTML = "";
    setIcon(container, iconId);
  }
</script>

<!-- display: contents prevents this wrapper from breaking flexbox/grid layouts -->
<span bind:this={container} class={className} style="display: contents;"></span>
