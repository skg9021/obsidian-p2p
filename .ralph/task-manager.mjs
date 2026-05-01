import fs from 'fs';
import path from 'path';

export class TaskManager {
    constructor(tasksPath, progressPath) {
        this.tasksPath = tasksPath;
        this.progressPath = progressPath;
        this.ensureProgressFile();
    }

    ensureProgressFile() {
        if (fs.existsSync(this.progressPath)) return;

        console.log(`📝 progress.md missing. Auto-generating from tasks.md...`);
        const tasksContent = fs.readFileSync(this.tasksPath, 'utf-8');
        const lines = tasksContent.split('\n');
        const progressLines = [];
        
        let currentTaskId = null;
        let currentTaskName = null;
        let inAcceptanceCriteria = false;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            
            // Check for task header
            const headerMatch = line.match(/^## (?:Issue #|Slice )(\d+):\s*(.*)/i);
            if (headerMatch) {
                currentTaskId = headerMatch[1];
                currentTaskName = headerMatch[2].trim();
                progressLines.push(`- [ ] ${currentTaskName} (#${currentTaskId})`);
                inAcceptanceCriteria = false;
                continue;
            }

            // Check for Acceptance Criteria section
            if (line.toLowerCase().includes('### acceptance criteria')) {
                inAcceptanceCriteria = true;
                continue;
            }

            // If in AC, grab the check items
            if (inAcceptanceCriteria && line.trim().startsWith('- [ ]')) {
                progressLines.push(`  ${line.trim()}`);
                continue;
            }

            // Reset AC if we hit a new section or separator
            if (line.startsWith('---') || line.startsWith('## ') || (inAcceptanceCriteria && line.trim() === '' && lines[i+1]?.startsWith('###'))) {
                inAcceptanceCriteria = false;
            }
        }

        if (progressLines.length === 0) {
            // Fallback for different header styles (simpler)
            for (const line of lines) {
                const match = line.match(/^## (.*)/);
                if (match && !match[1].toLowerCase().includes('tasks')) {
                    const idMatch = match[1].match(/(\d+)/);
                    const id = idMatch ? idMatch[1] : progressLines.length + 1;
                    const name = match[1].replace(/Slice \d+:|Issue #\d+:/i, '').trim();
                    progressLines.push(`- [ ] ${name} (#${id})`);
                }
            }
        }

        fs.writeFileSync(this.progressPath, progressLines.join('\n') + '\n');
    }

    getDoneTaskIds() {
        const content = fs.readFileSync(this.progressPath, 'utf-8');
        const lines = content.split('\n');
        const doneIds = new Set();
        for (const line of lines) {
            const match = line.match(/^\s*-\s*\[x\]\s*.*\s*\(#(\d+)\)/i);
            if (match) {
                doneIds.add(match[1]);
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
            const headerMatch = line.match(/^## (?:Issue #|Slice )(\d+)/i);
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
        const progressContent = fs.readFileSync(this.progressPath, 'utf-8');
        const doneIds = this.getDoneTaskIds();
        const specs = this.getTaskSpecs();
        const lines = progressContent.split('\n');

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const match = line.match(/^\s*-\s*\[\s*[ \/]\s*\]\s*(.*)\s*\(#(\d+)\)/);
            if (match) {
                const id = match[2];
                const name = match[1].trim();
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
                    for (let j = i + 1; j < lines.length; j++) {
                        const subLine = lines[j];
                        if (subLine.match(/^\s*-\s*\[/)) {
                            if (subLine.match(/^\s{2,}-\s*\[/)) {
                                subtasks.push(subLine);
                            } else {
                                break;
                            }
                        } else if (subLine.trim() !== '' && !subLine.match(/^\s*$/)) {
                            break;
                        }
                    }
                    return { name, id, spec, subtasks: subtasks.join('\n') };
                }
            }
        }
        return null;
    }

    verifyTask(taskId) {
        const content = fs.readFileSync(this.progressPath, 'utf-8');
        const lines = content.split('\n');
        return lines.some(line => line.match(/^\s*-\s*\[x\]/i) && line.includes(`(#${taskId})`));
    }
}
