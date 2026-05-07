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

function formatTimestamp(): string {
    const date = new Date();
    return useLocalTimestamp ? date.toLocaleString() : date.toISOString();
}

function createLogMethod(levelName: string, consoleMethod: 'log' | 'warn' | 'error', context?: string) {
    const levelValue = LEVELS[levelName];
    const levelLabel = LEVEL_LABELS[levelName];

    return function (msg: any, ...args: any[]) {
        if (levelValue < LEVELS[logger.level]) return;
        const prefix = `[${formatTimestamp()}] [${levelLabel}]${context ? ` [${context}]` : ''}`;
        
        if (typeof msg === 'string') {
            console[consoleMethod](`${prefix} ${msg}`, ...args);
        } else {
            console[consoleMethod](prefix, msg, ...args);
        }
    };
}

export interface ILogger {
    info(msg: any, ...args: any[]): void;
    warn(msg: any, ...args: any[]): void;
    error(msg: any, ...args: any[]): void;
    debug(msg: any, ...args: any[]): void;
    trace(msg: any, ...args: any[]): void;
    fatal(msg: any, ...args: any[]): void;
    level: string;
    withContext(context: string): ILogger;
}

const createLogger = (level: string = 'info', context?: string): ILogger => ({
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
