/**
 * Checks the report of `npm run mutation` (#225): a change that surely breaks
 * the audio must have been tried and noticed. Prints the results per file.
 */
import fs from 'node:fs';

const { files } = JSON.parse(fs.readFileSync('reports/mutation/mutation.json', 'utf8'));
// Accept any sample rate except 24 kHz.
const known = files['pcm-wav.js']?.mutants.find(
    ({ replacement }) => replacement === 'sampleRateHz === 24000');
if (known?.status !== 'Killed') {
    throw new Error('The known mutant in pcm-wav.js was not killed: ' + (known?.status || 'not found'));
}

const statuses = ['Killed', 'Timeout', 'Survived', 'NoCoverage'];
const lines = [
    `| File | ${statuses.join(' | ')} | Other |`,
    `| --- |${' ---: |'.repeat(statuses.length + 1)}`,
    ...Object.entries(files).map(([file, { mutants }]) => {
        const counts = statuses.map((status) => mutants.filter((mutant) => mutant.status === status).length);
        const other = mutants.length - counts.reduce((sum, count) => sum + count, 0);
        return `| ${file} | ${[...counts, other].join(' | ')} |`;
    }),
].join('\n');
console.log(lines);
if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Mutation testing\n\n${lines}\n`);
}
