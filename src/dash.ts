import { assertCourseOwner, db } from "./lib.js";
import { readiness, streak } from "../engine.mjs";

export function dashRoutes(app: any, h: any, uid: (r: any) => string) {
  const rows = async (sql: string, p: any[]) => (await db.query(sql, p)).rows;
  const attempts = (u: string, courseId: string) => rows(
    `SELECT a.id, e.difficulty, a.submitted_at, round(100*a.score/greatest(e.total_marks,1))::int pct,
            (SELECT count(*)::int FROM exam_questions WHERE exam_id=e.id) n
     FROM attempts a JOIN exams e ON e.id=a.exam_id
     WHERE a.user_id=$1 AND e.course_id=$2 AND a.submitted_at IS NOT NULL ORDER BY a.submitted_at DESC LIMIT 50`, [u, courseId]);

  // Topic readiness uses the engine's recency-aware mastery score.
  app.get("/dashboard", h(async (req: any, res: any) => {
    const { courseId } = req.query, lec = req.query.lecturerId || null, u = uid(req);
    await assertCourseOwner(courseId, u);
    // Independent queries run in parallel, so the page waits for the slowest one instead of the sum of all.
    const topicsQ = (async () => {
      const [p] = await rows(`SELECT count(distinct document_id)::int n FROM pq_questions WHERE course_id=$1 AND ($2::uuid IS NULL OR lecturer_id=$2::uuid)`, [courseId, lec]);
      return rows(
        `SELECT t.title, round(100.0*count(distinct q.document_id)/greatest(1,$3::int))::int pct
         FROM ccmas_topics t JOIN pq_questions q ON q.topic_id=t.id AND ($2::uuid IS NULL OR q.lecturer_id=$2::uuid)
         WHERE t.course_id=$1 GROUP BY t.title ORDER BY pct DESC LIMIT 6`, [courseId, lec, p.n]);
    })();
    const [topics, recent, masteryRows, [src], [weak], studyDays] = await Promise.all([
      topicsQ,
      attempts(u, courseId),
      rows(
        `SELECT t.id AS topic_id, t.title, t.weight,
                coalesce(sum(aa.score),0)::float AS earned,
                coalesce(sum(CASE WHEN aa.id IS NOT NULL THEN eq.marks ELSE 0 END),0)::float AS possible,
                max(a.submitted_at) AS last_seen
         FROM ccmas_topics t
         LEFT JOIN exam_questions eq ON eq.topic_id=t.id
         LEFT JOIN attempts a ON a.exam_id=eq.exam_id AND a.user_id=$2 AND a.submitted_at IS NOT NULL
         LEFT JOIN attempt_answers aa ON aa.attempt_id=a.id AND aa.exam_question_id=eq.id
         WHERE t.course_id=$1
         GROUP BY t.id ORDER BY t.position, t.title`, [courseId, u]),
      rows(`SELECT count(*)::int n FROM documents WHERE user_id=$1 AND course_id=$2 AND status='ready'`, [u, courseId]),
      rows(
        `SELECT t.title FROM attempt_answers aa JOIN attempts a ON a.id=aa.attempt_id
         JOIN exam_questions eq ON eq.id=aa.exam_question_id JOIN exams e ON e.id=a.exam_id JOIN ccmas_topics t ON t.id=eq.topic_id
         WHERE a.user_id=$1 AND e.course_id=$2 GROUP BY t.title ORDER BY sum(aa.score)/greatest(sum(eq.marks),1) ASC LIMIT 1`, [u, courseId]),
      rows(
        `SELECT day FROM study_days WHERE user_id=$1
         UNION SELECT a.submitted_at::date FROM attempts a WHERE a.user_id=$1 AND a.submitted_at IS NOT NULL`, [u]),
    ]);
    const mastery = readiness(masteryRows.map((t: any) => ({
      ...t,
      weight: t.weight == null ? 1 : Number(t.weight),
      earned: Number(t.earned) || 0,
      possible: Number(t.possible) || 0,
    })));
    res.json({
      readiness: masteryRows.length ? mastery.score : null,
      topics, recent: recent.slice(0, 3), sources: src.n, weak: weak?.title ?? null,
      streak: streak(studyDays.map((row: any) => row.day)),
    });
  }));

  app.get("/attempts", h(async (req: any, res: any) => {
    await assertCourseOwner(req.query.courseId, uid(req));
    res.json(await attempts(uid(req), req.query.courseId));
  }));

  app.get("/attempts/:id", h(async (req: any, res: any) => {
    const [a] = await rows(
      `SELECT a.id, a.score::float score, e.total_marks::float total, e.difficulty
       FROM attempts a JOIN exams e ON e.id=a.exam_id WHERE a.id=$1 AND a.user_id=$2`, [req.params.id, uid(req)]);
    if (!a) return res.status(404).json({ error: "Attempt not found." });
    const results = await rows(
      `SELECT eq.position, eq.text question, eq.marks::float max, aa.response, aa.score::float score, aa.feedback, eq.answer, eq.explanation, eq.verified, t.title topic
       FROM attempt_answers aa JOIN exam_questions eq ON eq.id=aa.exam_question_id LEFT JOIN ccmas_topics t ON t.id=eq.topic_id
       WHERE aa.attempt_id=$1 ORDER BY eq.position`, [a.id]);
    res.json({ ...a, results });
  }));

  app.get("/sources", h(async (req: any, res: any) => {
    await assertCourseOwner(req.query.courseId, uid(req));
    res.json(await rows(
      `SELECT d.id, d.kind, d.year, d.status, d.needs_ocr, d.storage_key name, d.created_at, l.name lecturer
       FROM documents d LEFT JOIN lecturers l ON l.id=d.lecturer_id
       WHERE d.user_id=$1 AND d.course_id=$2 ORDER BY d.created_at DESC`, [uid(req), req.query.courseId]));
  }));

  app.get("/pattern", h(async (req: any, res: any) => {
    await assertCourseOwner(req.query.courseId, uid(req));
    const [sp] = await rows(
      `SELECT profile, sample_size, confidence::float confidence FROM style_profiles
       WHERE course_id=$1 AND lecturer_id IS NOT DISTINCT FROM $2::uuid ORDER BY version DESC LIMIT 1`,
      [req.query.courseId, req.query.lecturerId || null]);
    res.json(sp ?? null);
  }));
}