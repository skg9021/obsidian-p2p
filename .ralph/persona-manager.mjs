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
`;

        if (role.toLowerCase() === 'implementer') {
            instructionText += `3. Exit after marking the task as [x] in progress.md and writing .ralph_commit_msg.\n`;
        } else if (role.toLowerCase() === 'reviewer') {
            instructionText += `3. You MUST produce ralph_review.json with status APPROVED or REJECTED.\n`;
        } else if (role.toLowerCase() === 'documenter') {
            instructionText += `3. Focus on updating documentation files or adding JSDoc comments. Do not change functional code.\n`;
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
