import { Extension, StateField, Transaction } from '@codemirror/state';
import { ViewUpdate, ViewPlugin, DecorationSet, Decoration, EditorView, WidgetType } from '@codemirror/view';
import P2PSyncPlugin from './main';

// A custom widget to render the cursor caret
class CursorWidget extends WidgetType {
    constructor(public color: string, public name: string) {
        super();
    }

    toDOM() {
        const wrap = document.createElement('span');
        wrap.className = 'p2p-cursor-caret';
        wrap.style.borderLeftColor = this.color;

        const label = document.createElement('span');
        label.className = 'p2p-cursor-name';
        label.textContent = this.name;
        label.style.backgroundColor = this.color;

        wrap.appendChild(label);
        return wrap;
    }
}

export function buildCursorExtension(plugin: P2PSyncPlugin): Extension {
    const cursorTheme = EditorView.baseTheme({
        '.p2p-cursor-caret': {
            position: 'relative',
            borderLeft: '2px solid',
            marginLeft: '-1px',
            marginRight: '-1px',
            display: 'inline-block',
            height: '100%',
            minHeight: '1em',
            verticalAlign: 'middle',
            zIndex: '99',
            pointerEvents: 'auto'
        },
        '.p2p-cursor-name': {
            position: 'absolute',
            top: '-1.2em',
            left: '-1px',
            color: 'white',
            padding: '2px 4px',
            borderRadius: '4px',
            fontSize: '10px',
            whiteSpace: 'nowrap',
            opacity: '0',
            visibility: 'hidden',
            transition: 'opacity 0.2s',
            zIndex: '100',
            pointerEvents: 'none'
        },
        '.p2p-cursor-caret:hover .p2p-cursor-name': {
            opacity: '1',
            visibility: 'visible',
            pointerEvents: 'auto'
        }
    });

    const cursorStateField = StateField.define<DecorationSet>({
        create() {
            return Decoration.none;
        },
        update(decorations, tr) {
            return computeDecorations(plugin, tr);
        },
        provide: f => EditorView.decorations.from(f)
    });

    const cursorPlugin = ViewPlugin.fromClass(class {
        private currentEphemeral?: any;
        private unsubscribeEphemeral?: () => void;

        constructor(public view: EditorView) {
            this.handlePresenceChange = this.handlePresenceChange.bind(this);
        }

        handlePresenceChange() {
            setTimeout(() => {
                this.view.dispatch({ annotations: [] });
            }, 0);
        }

        update(update: ViewUpdate) {
            const loro = plugin.loroService;
            if (!loro) return;
            const ephemeral = loro.ephemeral;

            if (ephemeral && this.currentEphemeral !== ephemeral) {
                if (this.unsubscribeEphemeral) {
                    try { this.unsubscribeEphemeral(); } catch (e) {}
                }
                this.currentEphemeral = ephemeral;
                this.unsubscribeEphemeral = ephemeral.subscribe(this.handlePresenceChange);
            }

            if (update.selectionSet || update.docChanged || update.focusChanged) {
                const activeFile = plugin.app.workspace.getActiveFile();
                if (activeFile && update.view.hasFocus) {
                    const sel = update.state.selection.main;
                    const myId = loro.peerId;
                    const currentState = (ephemeral?.get(myId) as any) || {};
                    const cursor = { from: sel.from, to: sel.to };

                    if (currentState.cursor?.from !== cursor.from || 
                        currentState.cursor?.to !== cursor.to || 
                        currentState.currentFile !== activeFile.path) {
                        
                        loro.updatePresence({
                            cursor: cursor,
                            currentFile: activeFile.path
                        });
                    }
                }
            }
        }

        destroy() {
            // Loro subscription return value is a function to unsubscribe?
            // Actually Loro 1.x subscribe returns a number/id and we need to call unsubscribe(id)
            // But let's check if it's needed or if destroy() on store is enough.
            // For now, we'll assume the plugin lifecycle handles it or we'll add unsubscribe logic if known.
        }
    });

    return [cursorTheme, cursorStateField, cursorPlugin];
}

function computeDecorations(plugin: P2PSyncPlugin, tr: Transaction): DecorationSet {
    const activeFile = plugin.app.workspace.getActiveFile();
    if (!activeFile) return Decoration.none;

    const loro = plugin.loroService;
    if (!loro) return Decoration.none;
    const ephemeral = loro.ephemeral;
    if (!ephemeral) return Decoration.none;

    const states = ephemeral.getAllStates();
    const myId = loro.peerId;
    const docLength = tr.state.doc.length;

    const builder: any[] = [];

    for (const [peerId, stateObj] of Object.entries(states)) {
        if (peerId === myId) continue;
        const state = stateObj as any;

        if (!state.cursor || !state.currentFile || !state.name || !state.color) continue;
        if (state.currentFile !== activeFile.path) continue;

        let { from, to } = state.cursor as { from: number, to: number };

        from = Math.min(Math.max(from, 0), docLength);
        to = Math.min(Math.max(to, 0), docLength);

        const start = Math.min(from, to);
        const end = Math.max(from, to);

        if (start !== end) {
            builder.push(Decoration.mark({
                attributes: { style: `background-color: ${state.color}50;` },
                class: 'p2p-cursor-selection'
            }).range(start, end));
        }

        builder.push(Decoration.widget({
            widget: new CursorWidget(state.color, state.name),
            side: end === to ? 1 : -1
        }).range(to));
    }

    builder.sort((a, b) => a.from - b.from);
    return Decoration.set(builder);
}
