import { execSync, spawn } from 'child_process';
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
                const args = [
                    '--model', modelToUse,
                    '--prompt', prompt,
                    '--approval-mode', 'yolo',
                    '--raw-output',
                    '--accept-raw-output-risk'
                ];
                
                fs.writeFileSync(logFile, `--- PROMPT ---\n${prompt}\n\n--- OUTPUT ---\n`, { flag: 'w' });
                
                let fullOutput = "";
                let errorOutput = "";

                const agentProcess = spawn('gemini', args);

                // Pipe output in real-time
                agentProcess.stdout.on('data', (data) => {
                    const chunk = data.toString();
                    fullOutput += chunk;
                    process.stdout.write(chunk); // Print to terminal
                    fs.appendFileSync(logFile, chunk); // Log to file
                });

                agentProcess.stderr.on('data', (data) => {
                    const chunk = data.toString();
                    errorOutput += chunk;
                    process.stderr.write(chunk); // Print to terminal
                    fs.appendFileSync(logFile, chunk); // Log to file
                });

                const exitCode = await new Promise((resolve) => {
                    agentProcess.on('close', resolve);
                });

                if (exitCode !== 0) {
                    throw { 
                        stdout: fullOutput, 
                        stderr: errorOutput,
                        status: exitCode
                    };
                }

                return fullOutput;
            } catch (error) {
                const stderr = error.stderr?.toString() || "";
                const stdout = error.stdout?.toString() || "";
                const fullLog = stdout + stderr;
                
                fs.appendFileSync(logFile, `\n--- ERROR ---\n${fullLog}`);

                if (fullLog.includes('429') || fullLog.includes('Too Many Requests') || fullLog.includes('RESOURCE_EXHAUSTED')) {
                    console.log(`\n  [${role}] ⚠️ Rate limit detected. Retrying in ${retryDelay / 1000}s...`);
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
