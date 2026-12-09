// Combine observations of one battle without repeating Pokémon or losing source text.
'use strict';

const { matchSpeciesHeading, nameKey, recognizedTerms, sameTeamSpecies, SPANISH_FILLER, UNCERTAIN_DETAIL, withoutOtherLabel,
    withoutScreenshotMark, Z_MOVE } = require('./PokemonTeamParser.js');

function detailParts(detail) {
    let raw = String(detail || '').trim().replace(/^[:;–—\s-]+/u, '');
    const attributes = { item: [], ability: [], nature: [], other: [] };
    const moves = [], remarks = [];
    // A remark in brackets after the details stays a remark: ": Stealth Rock (defensive set)".
    for (let group = raw.match(/\s*\(([^()]*)\)\s*$/u); group && !/^\s*(?:(?:Item|Ability|Nature|Other)\s*:|Z-Move|\+Speed|Hidden Ability)/iu.test(group[1]);
        group = raw.match(/\s*\(([^()]*)\)\s*$/u)) {
        if (group[1].trim()) remarks.unshift(group[1].trim());
        raw = raw.slice(0, group.index).trim();
    }
    // "Serperior ???" says the scout did not see its set.
    if (!raw || /^[-–—]+$/u.test(raw) || /^\?+$/u.test(raw)) return { attributes, moves, remarks, extra: '' };
    // Do not turn speculation, negation or prose into confirmed observations.
    if (/\b(?:not|no|without|maybe|might|probably|possibly|likely|seems|unsure|unknown|before|don't)\b/iu.test(raw) || UNCERTAIN_DETAIL.test(raw)) {
        return { attributes, moves, remarks, extra: raw };
    }
    const text = raw.replace(/\b(?:Item|Ability|Nature|Other)\s*:/giu, '')
        .replace(new RegExp(Z_MOVE.source, 'giu'), () => { attributes.other.push('Z-Move'); return ' '; })
        .replace(/\+\s*speed\b/giu, () => { attributes.other.push('+Speed'); return ' '; })
        .replace(/\bHidden Ability\b/gu, () => { attributes.other.push('Hidden Ability'); return ' '; });
    const { found, leftover } = recognizedTerms(text, { allowTypo: true });
    const remaining = leftover.replace(new RegExp(`\\b(?:item|ability|nature|other|with|and|holding|holds|has|using|is|a|the|moves?|${SPANISH_FILLER})\\b`, 'giu'), '').trim();
    if (remaining) return { attributes: { item: [], ability: [], nature: [], other: [] }, moves, remarks, extra: raw };
    for (const term of found) {
        const values = term.kind === 'move' ? moves : attributes[term.kind];
        if (values && !values.includes(term.name)) values.push(term.name);
    }
    return { attributes, moves, remarks, extra: '' };
}

function mergedLine(entry) {
    if (entry.lines.length === 1) return withoutOtherLabel(entry.lines[0].line);
    const attributes = { item: [], ability: [], nature: [], other: [] };
    const moves = [], extras = [], remarks = [];
    for (const observation of entry.lines) {
        const detail = detailParts(observation.detail);
        // New items, abilities and natures supersede earlier observations.
        for (const kind of ['item', 'ability', 'nature']) {
            if (detail.attributes[kind].length) attributes[kind] = detail.attributes[kind];
        }
        for (const value of detail.attributes.other) if (!attributes.other.includes(value)) attributes.other.push(value);
        for (const move of detail.moves) if (!moves.includes(move)) moves.push(move);
        if (detail.extra && !extras.some(extra => nameKey(extra) === nameKey(detail.extra))) extras.push(detail.extra);
        for (const remark of detail.remarks) if (!remarks.some(seen => nameKey(seen) === nameKey(remark))) remarks.push(remark);
    }
    const labels = { item: 'Item', ability: 'Ability', nature: 'Nature' };
    const metadata = Object.entries(labels).filter(([kind]) => attributes[kind].length)
        .map(([kind, label]) => `${label}: ${attributes[kind].join(', ')}`).concat(attributes.other);
    return `- ${entry.label}${metadata.length ? ` (${metadata.join('; ')})` : ''}`
        + (moves.length ? `: ${moves.join(', ')}` : '') + (extras.length ? `; ${extras.join('; ')}` : '')
        + (remarks.length ? ` (${remarks.join(', ')})` : '');
}

function mergeTeamLines(lines) {
    const entries = [], unassigned = [];
    for (const value of lines) {
        const body = String(value || '').trim().replace(/^[-•]\s*/u, '');
        if (!body || /^(?:none|n\/?a|null|[-–—\s]*)$/iu.test(body)) continue;
        const heading = matchSpeciesHeading(body, { allowTypo: true, allowBroadAlias: true });
        if (!heading?.species) { if (!unassigned.includes(body)) unassigned.push(body); continue; }
        let entry = entries.find(existing => sameTeamSpecies(existing.species, heading.species));
        if (!entry) {
            entry = { species: heading.species, label: body.slice(0, heading.end), lines: [] };
            entries.push(entry);
        } else if (heading.species === entry.species || heading.species.startsWith(`${entry.species}-`)) {
            entry.species = heading.species;
            entry.label = body.slice(0, heading.end);
        }
        const line = `- ${body}`;
        if (!entry.lines.some(observation => observation.line === line)) {
            entry.lines.push({ line, detail: body.slice(heading.end) });
        }
    }
    // A Pokémon another message of the report names is no longer only seen in the screenshot.
    for (const entry of entries) {
        if (!entry.lines.some(observation => withoutScreenshotMark(observation.line) === observation.line)) continue;
        const lines = [];
        for (const observation of entry.lines) {
            const line = withoutScreenshotMark(observation.line);
            if (!lines.some(kept => kept.line === line)) lines.push({ line, detail: withoutScreenshotMark(observation.detail) });
        }
        entry.lines = lines;
    }
    return { teamText: entries.slice(0, 6).map(mergedLine).join('\n'),
        overflow: entries.slice(6).map(mergedLine), unassigned };
}

function teamMergeNotice(merged) {
    return merged.overflow.length
        ? '*This report contains more than six Pokémon across its sources and needs source review. Extra source details are preserved in the original messages.*'
        : '';
}

module.exports = { mergeTeamLines, teamMergeNotice };
