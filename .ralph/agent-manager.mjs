import { execSync, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';

export class AgentManager {
    constructor(model = 'gemini-3-flash-preview', logDir = '.ralph/logs') {
        this.model = model;
        this.logDir = logDir;
        if (!fs.existsSync(this.logDir)) {
            fs.mkdirSync(this.logDir, { recursive: true });
        }
    }

    async run(prompt, taskId, role, iteration = 0, modelOverride = null) {
        const modelToUse = modelOverride || this.model;
        const logFile = path.join(this.logDir, `task_${taskId}_${role}_${iteration}.log`);
        let attempt = 1;
        const maxAttempts = 5;
        let retryDelay = 10000; // 10s

        while (attempt <= maxAttempts) {
            console.log(`  [${role}] Running agent (Attempt ${attempt}/${maxAttempts})...`);
            try {
                // Using gemini-cli directly. In a real environment, we'd use an SDK, 
                // but we stick to the existing toolchain.
                const args = [
                    '--model', modelToUse,
                    '--prompt', prompt,
                    '--approval-mode', 'yolo',
                    '--raw-output',
                    '--accept-raw-output-risk'
                ];
                
                // Write prompt to log for debugging
                fs.writeFileSync(logFile, `--- PROMPT ---\n${prompt}\n\n--- OUTPUT ---\n`, { flag: 'w' });
                
                const result = spawnSync('gemini', args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
                
                if (result.status !== 0) {
                    throw { 
                        stdout: result.stdout, 
                        stderr: result.stderr,
                        status: result.status
                    };
                }

                const output = result.stdout;
                fs.appendFileSync(logFile, output);
                return output;
            } catch (error) {
                const stderr = error.stderr?.toString() || "";
                const stdout = error.stdout?.toString() || "";
                const fullLog = stdout + stderr;
                
                fs.appendFileSync(logFile, `\n--- ERROR ---\n${fullLog}`);

                if (fullLog.includes('429') || fullLog.includes('Too Many Requests') || fullLog.includes('RESOURCE_EXHAUSTED')) {
                    console.log(`  [${role}] ⚠️ Rate limit detected. Retrying in ${retryDelay / 1000}s...`);
                    await new Promise(resolve => setTimeout(resolve, retryDelay));
                    retryDelay *= 2;
                    attempt++;
                } else {
                    throw new Error(`Agent failed for role ${role}: ${stderr}`);
                }
            }
        }
        throw new Error(`Max retries reached for role ${role}`);
    }
}
