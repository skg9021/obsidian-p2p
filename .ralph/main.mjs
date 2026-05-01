import { Orchestrator } from './orchestrator.mjs';
import fs from 'fs';

const args = process.argv.slice(2);
const phaseDir = args[0];
const maxTasks = parseInt(args[1] || '20');
const workflowPath = args[2];

if (!phaseDir) {
    console.error("Usage: node .ralph/main.mjs <phase_dir> [max_tasks] [workflow_path]");
    process.exit(1);
}

const config = {
    maxReviews: 3,
    model: 'gemini-3-flash-preview',
    workflowPath: workflowPath
};

// Load optional local config
if (fs.existsSync('.ralph/config.json')) {
    const localConfig = JSON.parse(fs.readFileSync('.ralph/config.json', 'utf-8'));
    Object.assign(config, localConfig);
}

console.log(`🚀 Starting Ralph V2 Loop for ${phaseDir}`);
console.log(`📍 Config: Model=${config.model}, Workflow=${config.workflowPath || 'default'}, MaxReviews=${config.maxReviews}, MaxTasks=${maxTasks}`);

const orchestrator = new Orchestrator(phaseDir, config);

async function start() {
    let tasksCompleted = 0;
    while (tasksCompleted < maxTasks) {
        try {
            await orchestrator.runTaskLoop();
            tasksCompleted++;
        } catch (error) {
            console.error(`\n❌ Loop failed at task #${tasksCompleted + 1}:`, error.message);
            process.exit(1);
        }
        
        console.log(`\n--- Completed ${tasksCompleted}/${maxTasks} tasks in this session ---`);
    }
}

start();
