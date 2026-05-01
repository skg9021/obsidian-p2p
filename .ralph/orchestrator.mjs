import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { execSync } from 'child_process';
import { TaskManager } from './task-manager.mjs';
import { AgentManager } from './agent-manager.mjs';
import { PersonaManager } from './persona-manager.mjs';

export class Orchestrator {
    constructor(phaseDir, config = {}) {
        this.phaseDir = phaseDir;
        this.config = config;
        this.model = config.model || 'gemini-3-flash-preview';
        
        // Create a unique run name from the phase path (e.g., milestone_3-phase_2)
        const relativePath = path.relative('.planning', phaseDir);
        const runName = relativePath.replace(/[\\/]/g, '-');
        
        this.workDir = path.join('.ralph', '.run', runName);
        this.logDir = path.join('.ralph', '.run', 'logs');

        if (!fs.existsSync(this.workDir)) fs.mkdirSync(this.workDir, { recursive: true });
        if (!fs.existsSync(this.logDir)) fs.mkdirSync(this.logDir, { recursive: true });

        this.taskManager = new TaskManager(
            `${phaseDir}/tasks.md`,
            `${phaseDir}/progress.md`
        );
        this.agentManager = new AgentManager(this.model, this.logDir);
        this.personaManager = new PersonaManager();
        this.prdFile = `${phaseDir}/PRD.md`;
        
        // Load workflow
        const workflowPath = config.workflowPath || path.join('.ralph', 'workflow.json');
        if (fs.existsSync(workflowPath)) {
            this.workflow = JSON.parse(fs.readFileSync(workflowPath, 'utf-8'));
        } else {
            // Default legacy workflow fallback
            this.workflow = {
                stages: [
                    { id: "implement", persona: "Implementer", skills: ["tdd"] },
                    { 
                        id: "review", 
                        persona: "Reviewer", 
                        loop_back_to: "implement", 
                        max_iterations: 3,
                        success_condition_file: "ralph_review.json",
                        success_condition_key: "status",
                        success_condition_value: "APPROVED"
                    }
                ]
            };
        }
    }

    getState() {
        const stateFile = path.join(this.workDir, 'state.json');
        if (fs.existsSync(stateFile)) {
            return JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
        }
        return null;
    }

    saveState(taskId, stageId, iteration) {
        fs.writeFileSync(path.join(this.workDir, 'state.json'), JSON.stringify({
            currentTask: taskId,
            currentStage: stageId,
            iteration: iteration
        }, null, 2));
    }

    clearState() {
        const stateFile = path.join(this.workDir, 'state.json');
        if (fs.existsSync(stateFile)) {
            fs.unlinkSync(stateFile);
        }
    }

    async runTaskLoop() {
        const task = this.taskManager.getNextTask();
        
        // Check if the current task in state is actually already done in tasks.md
        const state = this.getState();
        if (state && this.taskManager.verifyTask(state.currentTask)) {
            console.log(`✅ Task #${state.currentTask} detected as completed in tasks.md. Clearing runtime state.`);
            this.clearState();
            return this.runTaskLoop();
        }

        if (!task) {
            console.log("✅ No pending tasks found.");
            return;
        }

        console.log(`\n🎯 TARGET TASK: [#${task.id}] ${task.name}`);
        this.taskManager.setTaskStatus(task.id, 'In-progress');
        
        const prd = fs.readFileSync(this.prdFile, 'utf-8');

        let startStageIndex = 0;
        let iteration = 1;

        if (state && state.currentTask === task.id) {
            startStageIndex = this.workflow.stages.findIndex(s => s.id === state.currentStage);
            if (startStageIndex === -1) startStageIndex = 0;
            
            const currentStage = this.workflow.stages[startStageIndex];
            const maxIterations = currentStage.max_iterations || 3;
            
            if (state.iteration >= maxIterations) {
                console.log(`🔄 Task #${task.id} was at iteration limit (${state.iteration}/${maxIterations}). Resetting iteration to 1 for manual retry.`);
                iteration = 1;
            } else {
                console.log(`🔄 Resuming task #${task.id} from stage '${state.currentStage}' (Iteration ${state.iteration})`);
                iteration = state.iteration || 1;
            }
        }

        for (let i = startStageIndex; i < this.workflow.stages.length; i++) {
            const stage = this.workflow.stages[i];
            const prefix = iteration > 1 ? "🔄 [LOOPBACK] " : "🚀 ";
            console.log(`\n${prefix}STAGE: ${stage.id} [${stage.persona}] (Iteration ${iteration})`);
            
            this.saveState(task.id, stage.id, iteration);
            
            const output = await this.runStage(stage, task, prd, iteration);

            // Handle loop-back condition
            if (stage.loop_back_to) {
                const isSuccess = this.checkSuccess(stage);
                if (!isSuccess) {
                    if (iteration >= (stage.max_iterations || 3)) {
                        console.log(`❌ Max iterations (${stage.max_iterations}) reached for stage '${stage.id}'.`);
                        process.exit(1);
                    }
                    console.log(`❌ Stage '${stage.id}' FAILED. Looping back to '${stage.loop_back_to}'...`);
                    const loopTargetIndex = this.workflow.stages.findIndex(s => s.id === stage.loop_back_to);
                    if (loopTargetIndex !== -1) {
                        i = loopTargetIndex - 1; // Subtract 1 because the for loop will increment it
                        iteration++;
                        continue;
                    }
                } else {
                    console.log(`✅ Stage '${stage.id}' SUCCESS.`);
                    iteration = 1; // Reset iteration for next stages if needed
                }
            }
        }

        // 3. Final Verification and Commit
        this.taskManager.syncProgress();
        
        if (this.taskManager.verifyTask(task.id)) {
            console.log(`\n🎉 All AI stages for Task #${task.id} are complete.`);
            await this.pauseForConfirmation();
            await this.finalizeTask(task);
            this.taskManager.setTaskStatus(task.id, 'Done');
            this.clearState();
            return this.runTaskLoop();
        } else {
            console.log(`⚠️ Task #${task.id} was not marked as Done. Manual intervention required.`);
            process.exit(1);
        }
    }


    async runStage(stage, task, prd, iteration) {
        const skills = stage.skills || [];
        const role = stage.persona;
        
        // Load additional context if review failed
        let previousReview = "";
        const reviewFile = path.join(this.phaseDir, "ralph_review.json");
        if (iteration > 1 && fs.existsSync(reviewFile)) {
            try {
                previousReview = fs.readFileSync(reviewFile, 'utf-8');
            } catch (e) {
                console.log(`⚠️ Warning: Could not read review file for context: ${e.message}`);
            }
        }

        const prompt = await this.personaManager.assemblePrompt({
            role,
            taskSpec: `TASK ID: ${task.id}\nTASK NAME: ${task.name}\nTASK CONTENT: ${task.spec}`,
            prd,
            skills,
            previousReview,
            reviewFilePath: reviewFile,
            runName: path.basename(this.workDir)
        });

        // Use stage model override if present
        return await this.agentManager.run(prompt, task.id, role, iteration, stage.model);
    }

    checkSuccess(stage) {
        if (!stage.success_condition_file) return true;

        const filePath = path.join(this.workDir, stage.success_condition_file);
        if (!fs.existsSync(filePath)) {
            console.log(`⚠️ Warning: Success condition file not found: ${filePath}`);
            return false;
        }

        try {
            const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
            const value = data[stage.success_condition_key];
            return value === stage.success_condition_value;
        } catch (e) {
            console.log(`⚠️ Error parsing success condition file: ${e.message}`);
            return false;
        }
    }
    
    async pauseForConfirmation() {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout
        });

        return new Promise(resolve => {
            rl.question('\n👀 AI work is done. Please review the changes on disk.\n👉 Press [Enter] to COMMIT and PUSH, or Ctrl+C to abort...', () => {
                rl.close();
                resolve();
            });
        });
    }

    async finalizeTask(task) {
        console.log(`\n💾 Finalizing Task #${task.id}...`);
        execSync('git add .');
        
        const branch = execSync('git rev-parse --abbrev-ref HEAD').toString().trim();
        const commitMsgFile = path.join(this.workDir, '.ralph_commit_msg');
        const commitMsg = fs.existsSync(commitMsgFile) 
            ? fs.readFileSync(commitMsgFile, 'utf-8') 
            : `feat: complete task #${task.id} - ${task.name}`;

        console.log(`📝 Committing: ${commitMsg.split('\n')[0]}`);
        
        fs.writeFileSync('.ralph_commit_msg_tmp', commitMsg);
        execSync('git commit -F .ralph_commit_msg_tmp');
        fs.unlinkSync('.ralph_commit_msg_tmp');
        if (fs.existsSync(commitMsgFile)) fs.unlinkSync(commitMsgFile);

        console.log(`🔄 Pushing to origin ${branch}...`);
        execSync(`git push origin ${branch}`);
        console.log(`🏁 Task #${task.id} is officially complete.`);
    }
}
