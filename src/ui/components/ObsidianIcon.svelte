<script lang="ts">
  import { setIcon } from "obsidian";

  // Accept the icon name, and allow passing custom classes
  // (like "svg-icon" or "clickable-icon")
  let { iconId, class: className = "" } = $props();

  let container: HTMLElement;

  // $effect runs when the component mounts, and re-runs if iconId changes
  $effect(() => {
    if (container && iconId) {
      container.innerHTML = ""; // Clear any existing SVG
      setIcon(container, iconId);
    }
  });
</script>

<!-- display: contents prevents this wrapper from breaking flexbox/grid layouts -->
<span bind:this={container} class={className} style="display: contents;"></span>
