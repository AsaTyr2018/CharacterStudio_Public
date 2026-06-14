const { AppError } = require("../lib/errors");
const { query } = require("./db");

async function assignJobOwner(jobId, userId) {
  await query(
    `INSERT INTO job_owners (job_id, owner_user_id)
     VALUES ($1, $2)
     ON CONFLICT (job_id) DO UPDATE SET owner_user_id = EXCLUDED.owner_user_id`,
    [jobId, userId]
  );
}

async function getJobOwnerId(jobId) {
  const result = await query(
    `SELECT owner_user_id FROM job_owners WHERE job_id = $1 LIMIT 1`,
    [jobId]
  );
  return result.rows[0]?.owner_user_id || null;
}

async function canAccessJob(user, jobId) {
  if (!user?.id) {
    return false;
  }
  if (user.role === "admin") {
    return true;
  }
  const ownerUserId = await getJobOwnerId(jobId);
  return ownerUserId === user.id;
}

async function requireJobAccess(user, jobId) {
  const allowed = await canAccessJob(user, jobId);
  if (!allowed) {
    throw new AppError("Job not found.", 404);
  }
}

async function filterJobsForUser(user, jobs) {
  if (!user?.id) {
    return [];
  }
  if (user.role === "admin") {
    return jobs;
  }
  if (!Array.isArray(jobs) || jobs.length === 0) {
    return [];
  }
  const jobIds = jobs.map((job) => String(job.id || "")).filter(Boolean);
  if (jobIds.length === 0) {
    return [];
  }
  const result = await query(
    `SELECT job_id FROM job_owners WHERE owner_user_id = $1 AND job_id = ANY($2::text[])`,
    [user.id, jobIds]
  );
  const allowedIds = new Set(result.rows.map((row) => row.job_id));
  return jobs.filter((job) => allowedIds.has(job.id));
}

module.exports = {
  assignJobOwner,
  getJobOwnerId,
  canAccessJob,
  requireJobAccess,
  filterJobsForUser,
};
