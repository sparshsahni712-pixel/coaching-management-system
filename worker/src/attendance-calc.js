// Pure attendance maths (no I/O) so it can be unit tested.
// Rule: percentage = present / (present + absent) * 100. N/A, unmarked and legacy late/leave rows
// are NOT in the denominator and N/A is never treated as present. No applicable records => null (shown as "N/A").

export function percentage(present, absent) {
  const denominator = present + absent;
  if (denominator === 0) return null;
  return Math.round((present / denominator) * 1000) / 10;
}

export function emptyCounts() {
  return { present: 0, absent: 0, na: 0, other: 0 };
}

export function addStatus(counts, status) {
  if (status === "present") counts.present += 1;
  else if (status === "absent") counts.absent += 1;
  else if (status === "na") counts.na += 1;
  else counts.other += 1; // legacy late/leave
  return counts;
}

export function withPercentage(counts) {
  return { ...counts, percentage: percentage(counts.present, counts.absent) };
}

// rows: [{ student_id, batch_id, attendance_date, status }]  students: [{ id, batch_id, admission_number, name }]
export function summarize(rows, students) {
  const total = emptyCounts();
  const byStudent = new Map();
  const byBatch = new Map();
  const byDate = new Map();

  for (const row of rows) {
    addStatus(total, row.status);
    if (!byStudent.has(row.student_id)) byStudent.set(row.student_id, emptyCounts());
    addStatus(byStudent.get(row.student_id), row.status);
    if (!byBatch.has(row.batch_id)) byBatch.set(row.batch_id, emptyCounts());
    addStatus(byBatch.get(row.batch_id), row.status);
    if (!byDate.has(row.attendance_date)) byDate.set(row.attendance_date, emptyCounts());
    addStatus(byDate.get(row.attendance_date), row.status);
  }

  return {
    total: withPercentage(total),
    by_student: students.map(s => ({
      student_id: s.id,
      batch_id: s.batch_id,
      admission_number: s.admission_number || null,
      name: s.name,
      ...withPercentage(byStudent.get(s.id) || emptyCounts())
    })),
    by_batch: [...byBatch.entries()].map(([batch_id, c]) => ({ batch_id, ...withPercentage(c) })),
    by_date: [...byDate.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([date, c]) => ({ date, ...withPercentage(c) }))
  };
}
