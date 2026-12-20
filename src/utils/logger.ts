import { Logger as CoreLogger } from '../core/ports';
import { LogBuffer, LogLevel } from '../core/sync/diagnostics';
import { P2PSettings } from '../settings-types';

// Flag to toggle between Local Time and UTC for log timestamps
const useLocalTimestamp = true;

// Pino-compatible log level numeric values
const LEVELS: Record<string, number> = {
    fatal: 60,
    error: 50,
    warn: 40,
    info: 30,
    debug: 20,
    trace: 10,
};

// Human-readable level labels
const LEVEL_LABELS: Record<string, string> = {
    fatal: 'FATAL',
    error: 'ERROR',
    warn: 'WARN',
    info: 'INFO',
    debug: 'DEBUG',
    trace: 'TRACE',
};

let attachedLogBuffer: LogBuffer | null = null;

/**
 * Attach (or detach with `null`) a core `LogBuffer` so every log call appends
 * to the in-memory ring buffer regardless of console debug log settings.
 */
export function attachLogBuffer(buf: LogBuffer | null): void {
    attachedLogBuffer = buf;
}

export function getAttachedLogBuffer(): LogBuffer | null {
    return attachedLogBuffer;
}

function toCoreLogLevel(levelName: string): LogLevel {
    switch (levelName) {
        case 'fatal':
        case 'error':
            return 'error';
        case 'warn':
            return 'warn';
        case 'info':
            return 'info';
        default:
            return 'debug';
    }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return (
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value) &&
        !(value instanceof Error) &&
        !(value instanceof Date) &&
        !(value instanceof Uint8Array)
    );
}

function appendToBuffer(levelName: string, context: string | undefined, msg: unknown, args: unknown[]): void {
    if (!attachedLogBuffer) return;

    const level = toCoreLogLevel(levelName);
    let message: string;
    let data: Record<string, unknown> | undefined;

    if (typeof msg === 'string') {
        message = msg;
        if (args.length === 1 && args[0] === undefined) {
            if (context) {
                data = { context };
            }
        } else if (args.length === 1 && isPlainRecord(args[0])) {
            data = context ? { context, ...args[0] } : { ...args[0] };
        } else if (args.length > 0) {
            data = context ? { context, args } : { args };
        } else if (context) {
            data = { context };
        }
    } else {
        message = msg instanceof Error ? msg.message : String(msg);
        data = {
            ...(context ? { context } : {}),
            value: msg,
            ...(args.length > 0 ? { args } : {}),
        };
    }

    attachedLogBuffer.append({ level, msg: message, ...(data ? { data } : {}) });
}

function formatTimestamp(): string {
    const date = new Date();
    return useLocalTimestamp ? date.toLocaleString() : date.toISOString();
}

function createLogMethod(levelName: string, consoleMethod: 'log' | 'warn' | 'error', context?: string) {
    const levelValue = LEVELS[levelName];
    const levelLabel = LEVEL_LABELS[levelName];

    return function (msg: unknown, ...args: unknown[]) {
        appendToBuffer(levelName, context, msg, args);

        if (levelValue < LEVELS[logger.level]) return;
        const prefix = `[${formatTimestamp()}] [${levelLabel}]${context ? ` [${context}]` : ''}`;

        if (typeof msg === 'string') {
            console[consoleMethod](`${prefix} ${msg}`, ...args);
        } else {
            console[consoleMethod](prefix, msg, ...args);
        }
    };
}

export interface ILogger extends CoreLogger {
    info(msg: unknown, ...args: unknown[]): void;
    warn(msg: unknown, ...args: unknown[]): void;
    error(msg: unknown, ...args: unknown[]): void;
    debug(msg: unknown, ...args: unknown[]): void;
    trace(msg: unknown, ...args: unknown[]): void;
    fatal(msg: unknown, ...args: unknown[]): void;
    level: string;
    withContext(context: string): ILogger;
}

const createLogger = (level = 'info', context?: string): ILogger => ({
    level,
    info: createLogMethod('info', 'log', context),
    warn: createLogMethod('warn', 'warn', context),
    error: createLogMethod('error', 'error', context),
    debug: createLogMethod('debug', 'log', context),
    trace: createLogMethod('trace', 'log', context),
    fatal: createLogMethod('fatal', 'error', context),
    withContext(newContext: string) {
        return createLogger(this.level, context ? `${context}:${newContext}` : newContext);
    }
});

/**
 * Global logger instance.
 * Configured for Obsidian environment (standard output).
 */
export const logger: ILogger = createLogger('info');

/**
 * Configure the global logger instance based on user settings
 */
export function updateLoggerSettings(settings: P2PSettings) {
    if (!settings.enableDebugLogs) {
        logger.level = 'warn';
    } else {
        logger.level = settings.debugLevel || 'info';
    }
}
