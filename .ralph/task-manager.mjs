import fs from 'fs';
import path from 'path';

export class TaskManager {
    constructor(tasksPath, progressPath) {
        this.tasksPath = tasksPath;
        this.progressPath = progressPath;
        this.syncProgress();
    }

    syncProgress() {
        if (!fs.existsSync(this.tasksPath)) return;

        const tasksContent = fs.readFileSync(this.tasksPath, 'utf-8');
        const lines = tasksContent.split('\n');
        const progressLines = [];
        
        let currentTaskId = null;
        let currentTaskName = null;
        let isTaskDone = false;
        let inAcceptanceCriteria = false;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            
            // Check for task header
            const headerMatch = line.match(/^##\s*(?:Issue #|Slice )(\d+):\s*(.*)/i);
            if (headerMatch) {
                currentTaskId = headerMatch[1];
                currentTaskName = headerMatch[2].trim();
                
                // Peek next line for status
                const nextLine = lines[i+1] || "";
                isTaskDone = nextLine.toLowerCase().includes('status: done');
                
                progressLines.push(`- [${isTaskDone ? 'x' : ' '}] ${currentTaskName} (#${currentTaskId})`);
                inAcceptanceCriteria = false;
                continue;
            }

            // Check for Acceptance Criteria section
            if (line.toLowerCase().includes('### acceptance criteria')) {
                inAcceptanceCriteria = true;
                continue;
            }

            // If in AC, grab the check items
            if (inAcceptanceCriteria && line.trim().startsWith('- [')) {
                progressLines.push(`  ${line.trim()}`);
                continue;
            }

            // Reset AC if we hit a new section or separator
            if (line.startsWith('---') || line.startsWith('## ') || (inAcceptanceCriteria && line.trim() === '' && lines[i+1]?.startsWith('###'))) {
                inAcceptanceCriteria = false;
            }
        }

        fs.writeFileSync(this.progressPath, progressLines.join('\n') + '\n');
    }

    setTaskStatus(taskId, status) {
        if (!fs.existsSync(this.tasksPath)) return;
        const content = fs.readFileSync(this.tasksPath, 'utf-8');
        const lines = content.split('\n');
        const newLines = [];
        let updated = false;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            newLines.push(line);
            const headerMatch = line.match(new RegExp(`^##\\s*(?:Issue #|Slice )(${taskId})`, 'i'));
            if (headerMatch) {
                // Check if next line is already a status line
                const nextLine = lines[i+1] || "";
                if (nextLine.toLowerCase().includes('status:')) {
                    newLines.push(`Status: ${status}`);
                    i++; // Skip the old status line
                } else {
                    newLines.push(`Status: ${status}`);
                }
                updated = true;
            }
        }

        if (updated) {
            fs.writeFileSync(this.tasksPath, newLines.join('\n'));
            this.syncProgress();
        }
    }

    getDoneTaskIds() {
        const content = fs.readFileSync(this.tasksPath, 'utf-8');
        const lines = content.split('\n');
        const doneIds = new Set();
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const match = line.match(/^##\s*(?:Issue #|Slice )(\d+)/i);
            if (match) {
                const id = match[1];
                const nextLine = lines[i+1] || "";
                if (nextLine.toLowerCase().includes('status: done')) {
                    doneIds.add(id);
                }
            }
        }
        return doneIds;
    }

    getTaskSpecs() {
        const content = fs.readFileSync(this.tasksPath, 'utf-8');
        const lines = content.split('\n');
        const specs = {};
        let currentId = null;
        let currentBlock = [];

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const headerMatch = line.match(/^##\s*(?:Issue #|Slice )(\d+)/i);
            if (headerMatch) {
                if (currentId) specs[currentId] = currentBlock.join('\n');
                currentId = headerMatch[1];
                currentBlock = [line];
            } else if (currentId) {
                if (line.startsWith('---')) {
                    specs[currentId] = currentBlock.join('\n');
                    currentId = null;
                    currentBlock = [];
                } else {
                    currentBlock.push(line);
                }
            }
        }
        if (currentId) specs[currentId] = currentBlock.join('\n');
        return specs;
    }

    getNextTask() {
        const content = fs.readFileSync(this.tasksPath, 'utf-8');
        const lines = content.split('\n');
        const doneIds = this.getDoneTaskIds();
        const specs = this.getTaskSpecs();

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const match = line.match(/^##\s*(?:Issue #|Slice )(\d+):\s*(.*)/i);
            if (match) {
                const id = match[1];
                const name = match[2].trim();
                
                const nextLine = lines[i+1] || "";
                if (nextLine.toLowerCase().includes('status: done')) continue;

                const spec = specs[id] || "";

                // Parse dependencies
                const depMatch = spec.match(/### Blocked by\s*([\s\S]*?)(?=###|$|---)/);
                let blocked = false;
                if (depMatch) {
                    const depsText = depMatch[1];
                    const deps = [...depsText.matchAll(/(?:#|Slice\s+)(\d+)/gi)].map(m => m[1]);
                    for (const depId of deps) {
                        if (!doneIds.has(depId)) {
                            blocked = true;
                            break;
                        }
                    }
                }

                if (!blocked) {
                    let subtasks = [];
                    let inAC = false;
                    const specLines = spec.split('\n');
                    for (const sLine of specLines) {
                        if (sLine.toLowerCase().includes('### acceptance criteria')) {
                            inAC = true;
                            continue;
                        }
                        if (inAC && sLine.trim().startsWith('- [')) {
                            subtasks.push(sLine.trim());
                        } else if (inAC && sLine.startsWith('###')) {
                            inAC = false;
                        }
                    }
                    return { name, id, spec, subtasks: subtasks.join('\n') };
                }
            }
        }
        return null;
    }

    verifyTask(taskId) {
        const content = fs.readFileSync(this.tasksPath, 'utf-8');
        const lines = content.split('\n');
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (line.match(new RegExp(`^##\\s*(?:Issue #|Slice )(${taskId})`, 'i'))) {
                const nextLine = lines[i+1] || "";
                return nextLine.toLowerCase().includes('status: done');
            }
        }
        return false;
    }
}
