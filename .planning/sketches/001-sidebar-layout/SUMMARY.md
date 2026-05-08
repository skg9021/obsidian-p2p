# Sketch 001: Sidebar UI Summary

## Overview
This sketch demonstrates the high-fidelity interactive prototype for the Obsidian P2P sidebar. It uses `src/ui/design-tokens.css` for visual consistency and implements the key interaction patterns requested in the PRD.

## Interaction Highlights
- **Tab Switching**: Smooth transitions between Rooms, Queue, History, and Settings.
- **Drill-down Navigation**: Clicking a room slides in a detailed peer view, essential for managing many-to-many P2P connections.
- **Visual Feedback**: Progress bars for transfers, status dots for peer availability, and directional icons (⬆️/⬇️) for sync flow.
- **Theme Support**: Built-in toggle to test both Light and Dark modes using the centralized theme system.

## Design Specification for Svelte Implementation
- **Layout**: Use a vertical flex container with a fixed-height tab bar and scrollable content area.
- **State Management**: 
    - `activeTab`: String ('rooms', 'queue', 'history', 'settings')
    - `drillDownOpen`: Boolean
    - `selectedRoom`: Object (for drill-down content)
- **Components**:
    - `TabBar`: Segmented or flat tabs.
    - `RoomList` & `PeerList`: List items with status indicators.
    - `SyncQueue`: List items with progress bars (Bits UI progress component).
    - `HistoryCollator`: Grouped events with participant avatars.
- **Theme**: Inject the `Theme Override` setting into a global Svelte store to apply the correct data-theme attribute.

## Artifacts
- [Interactive Prototype](./index.html)
- [Theme Definitions](../themes/default.css)
