export function parseFixedUtcOffset(raw = '') {
    const m = String(raw || '').trim().match(/^(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?$/i);
    if (!m) return null;
    const sign = m[1] === '-' ? -1 : 1;
    const hours = Number(m[2]);
    const mins = Number(m[3] || 0);
    if (hours > 14 || mins >= 60 || (hours === 14 && mins !== 0)) return null;
    const totalMinutes = sign * (hours * 60 + mins);
    const label = `${m[1]}${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
    return { totalMinutes, label: `UTC${label}` };
}

export function formatClockFromFixedOffset(nowDate, offset) {
    const shifted = new Date(nowDate.getTime() + offset.totalMinutes * 60_000);
    const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' }).format(shifted);
    const date = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }).format(shifted);
    const time12 = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true, timeZone: 'UTC' }).format(shifted);
    const time24 = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'UTC' }).format(shifted);
    const formatted = `${weekday}, ${date} at ${time12} (${offset.label})`;
    return {
        formatted,
        time12,
        time24,
        date,
        weekday,
        iso: shifted.toISOString().replace('Z', offset.label.slice(3)),
        timezone: offset.label,
        utcOffset: offset.label.slice(3),
        year: shifted.getUTCFullYear(),
        utcFormatted: new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeStyle: 'long', timeZone: 'UTC' }).format(nowDate)
    };
}

function formatClockForIanaTimezone(nowDate, tz) {
    const dtf = new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeStyle: 'long', timeZone: tz });
    const resolvedTz = dtf.resolvedOptions().timeZone || tz;
    const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: resolvedTz }).format(nowDate);
    const date = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: resolvedTz }).format(nowDate);
    const time12 = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true, timeZone: resolvedTz }).format(nowDate);
    const time24 = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: resolvedTz }).format(nowDate);
    let utcOffset;
    try {
        const offsetPart = new Intl.DateTimeFormat('en-US', { timeZone: resolvedTz, timeZoneName: 'longOffset' })
            .formatToParts(nowDate)
            .find(p => p.type === 'timeZoneName')?.value || '';
        utcOffset = offsetPart;
    } catch {
        utcOffset = '';
    }
    return {
        formatted: dtf.format(nowDate),
        time12,
        time24,
        date,
        weekday,
        iso: nowDate.toISOString(),
        timezone: resolvedTz,
        utcOffset,
        utcFormatted: new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeStyle: 'long', timeZone: 'UTC' }).format(nowDate),
        year: Number(new Intl.DateTimeFormat('en-US', { year: 'numeric', timeZone: resolvedTz }).format(nowDate))
    };
}

export function tryFormatValidIanaZone(candidate, nowDate) {
    const tz = String(candidate || '').trim();
    if (!tz) return null;
    try {
        return formatClockForIanaTimezone(nowDate, tz);
    } catch {
        return null;
    }
}
