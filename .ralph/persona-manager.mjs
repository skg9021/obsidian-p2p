import fs from 'fs';
import path from 'path';

export class PersonaManager {
    constructor(baseDir = '.ralph') {
        this.baseDir = baseDir;
        this.personasDir = path.join(baseDir, 'personas');
        this.agentsFile = 'AGENTS.md';
    }

    async getSystemRules() {
        if (fs.existsSync(this.agentsFile)) {
            return fs.readFileSync(this.agentsFile, 'utf-8');
        }
        return "";
    }

    async getPersona(role) {
        const personaPath = path.join(this.personasDir, `${role.toLowerCase()}.md`);
        if (fs.existsSync(personaPath)) {
            return fs.readFileSync(personaPath, 'utf-8');
        }
        return `Role: ${role}\nYour goal is to complete the assigned task according to the PRD and system rules.`;
    }

    async getSkillInstructions(skillName) {
        // Skill lookup logic. For now, we assume skills are in ./.agents/skills/
        const skillPath = path.join('.agents/skills', skillName, 'SKILL.md');
        if (fs.existsSync(skillPath)) {
            return fs.readFileSync(skillPath, 'utf-8');
        }
        return "";
    }

    async assemblePrompt(config) {
        const { role, taskSpec, prd, diff, commitMsg, previousReview, skills = [] } = config;

        const systemRules = await this.getSystemRules();
        const persona = await this.getPersona(role);
        
        let skillText = "";
        for (const skill of skills) {
            const instructions = await this.getSkillInstructions(skill);
            if (instructions) {
                skillText += `\n--- SKILL: ${skill} ---\n${instructions}\n`;
            }
        }

        let contextText = "";
        if (diff) contextText += `\n--- CHANGES (DIFF) ---\n${diff}\n`;
        if (commitMsg) contextText += `\n--- PROPOSED COMMIT MESSAGE ---\n${commitMsg}\n`;
        if (previousReview) contextText += `\n--- PREVIOUS REVIEW FEEDBACK ---\n${previousReview}\n`;

        let instructionText = `
Instructions:
1. Summarize your plan and reasoning first.
2. Use tools to implement or review as required.
3. SAFETY: Always use the linux 'timeout' utility when running tests or potentially hanging commands (e.g., 'timeout 60s npm test').
`;

        if (role.toLowerCase() === 'implementer') {
            instructionText += `4. Check the review file at: ${config.reviewFilePath || 'ralph_review.json'}. IMPORTANT: If this file is ignored by 'read_file', use 'run_shell_command' (e.g., 'cat') to read it and 'run_shell_command' (e.g., 'printf ... > ...') or 'write_to_file' (if allowed) to update it. For any "Pending" comments you fix, update their status to "Resolved".\n`;
            instructionText += `5. Exit after marking the task as [x] in the phase tasks.md and writing the commit message to: .ralph/.run/${config.runName || 'current'}/.ralph_commit_msg.\n`;
        } else if (role.toLowerCase() === 'reviewer') {
            instructionText += `4. Read existing review file at: ${config.reviewFilePath || 'ralph_review.json'}. If a "Resolved" comment is fixed, DELETE it. If not, mark as "Pending".\n`;
            instructionText += `5. You MUST produce the review file at the SAME PATH (${config.reviewFilePath || 'ralph_review.json'}) with overall_status APPROVED (if empty) or REJECTED. IMPORTANT: If 'write_to_file' fails due to ignore patterns, use 'run_shell_command' to create it.\n`;
            instructionText += `6. CRITICAL: You are a READ-ONLY reviewer. Do not modify any source code or tests. Your role is to provide feedback, not to fix the implementation yourself.\n`;
        } else if (role.toLowerCase() === 'documenter') {
            instructionText += `4. Focus on updating documentation files or adding JSDoc comments. Do not change functional code.\n`;
            instructionText += `5. Your work is the final stage of the AI pipeline before user review. Ensure all new features are well-documented.\n`;
        }

        return `System Rules:
${systemRules}

---
Persona: ${role}
${persona}

---
Phase PRD:
${prd}

---
Mission:
${taskSpec}
${skillText}
${contextText}

---
${instructionText}
`;
    }
}
