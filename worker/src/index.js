import { summarize as summarizeAttendance } from "./attendance-calc.js";
const ROLES = new Set(["admin", "student", "teacher", "parent"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const val = (env, key) =>
  String(env[key] || "").trim().replace(/^["']|["']$/g, "").trim();

const baseUrl = env =>
  val(env, "SUPABASE_URL").replace(/\/+$/, "").replace(/\/(rest|auth)\/v1$/, "");

async function sb(env, path, options = {}) {
  const {
    method = "GET",
    token,
    service = false,
    body,
    prefer
  } = options;

  const key = val(env, service ? "SUPABASE_SERVICE_ROLE_KEY" : "SUPABASE_ANON_KEY");

  const response = await fetch(baseUrl(env) + path, {
    method,
    headers: {
      apikey: key,
      Authorization: "Bearer " + (token || key),
      "Content-Type": "application/json",
      ...(prefer ? { Prefer: prefer } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });

  const raw = await response.text();
  let json = null;

  try {
    json = raw ? JSON.parse(raw) : null;
  } catch {}

  return { ok: response.ok, status: response.status, json };
}

function decodeJwt(token) {
  try {
    const part = token.split(".")[1];
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(base64));
  } catch {
    throw new HttpError(401, "Invalid session token");
  }
}

async function authenticate(env, token) {
  if (!token) throw new HttpError(401, "Sign in first");
  const result = await sb(env, "/auth/v1/user", { token });

  if (!result.ok || !result.json?.id) {
    throw new HttpError(401, "Invalid login session");
  }
  const claims = decodeJwt(token);

  if (!UUID.test(claims.session_id || "")) {
    throw new HttpError(401, "Invalid session ID");
  }

  return {
    userId: result.json.id,
    sessionId: claims.session_id,
    claims
  };
}


async function getActiveProfile(env, auth) {
  const active = await sb(
    env,
    `/rest/v1/active_profile_sessions?session_id=eq.${auth.sessionId}&auth_user_id=eq.${auth.userId}&select=profile_id`,
    { service: true }
  );

  if (!active.ok || !active.json?.length) {
    throw new HttpError(403, "Select a profile first");
  }

  const profileId = active.json[0].profile_id;

  if (!UUID.test(profileId || "")) {
    throw new HttpError(403, "Invalid active profile");
  }

  const mapping = await sb(
    env,
    `/rest/v1/user_profile_links?auth_user_id=eq.${auth.userId}&profile_id=eq.${profileId}&select=profile_id`,
    { service: true }
  );

  if (!mapping.ok || !mapping.json?.length) {
    throw new HttpError(403, "Profile is not linked to this account");
  }

  const result = await sb(
    env,
    `/rest/v1/profiles?id=eq.${profileId}&select=id,institute_id,full_name,role`,
    { service: true }
  );

  if (!result.ok || !result.json?.length) {
    throw new HttpError(403, "Profile not found");
  }

  return result.json[0];
}
async function requireAdmin(env, auth) {
  const profile = await getActiveProfile(env, auth);

  if (profile.role !== "admin" || !profile.institute_id) {
    throw new HttpError(403, "Admins only");
  }

  return profile;
}

async function findUserByEmail(env, email) {
  for (let page = 1; page <= 10; page++) {
    const result = await sb(
      env,
      `/auth/v1/admin/users?page=${page}&per_page=1000`,
      { service: true }
    );

    if (!result.ok) throw new HttpError(502, "Could not look up users");

    const users = result.json?.users || [];
    const found = users.find(
      user => (user.email || "").toLowerCase() === email
    );

    if (found) return found;
    if (users.length < 1000) break;
  }

  return null;

async function createProfile(env, admin, body) {
  const name = String(body.full_name || "").trim();
  const role = body.role;

  if (!ROLES.has(role)) {
    throw new HttpError(400, "Invalid role");
  }

  if (role === "admin") {
    throw new HttpError(400, "Admin profiles cannot be created here");
  }

  if (name.length < 2 || name.length > 100) {
    throw new HttpError(400, "Full name must be 2-100 characters");
  }

  // Parent contact-only profile: no email or login invitation
  if (role === "parent") {
    const whatsapp = String(body.whatsapp_number || "").trim();
    const optIn = body.whatsapp_opt_in === true;

    if (!/^\+[1-9][0-9]{7,14}$/.test(whatsapp)) {
      throw new HttpError(
        400,
        "Enter a valid WhatsApp number with country code, e.g. +919876543210"
      );
    }

    const profileId = crypto.randomUUID();

    const profile = await sb(env, "/rest/v1/profiles", {
      method: "POST",
      service: true,
      prefer: "return=minimal",
      body: {
        id: profileId,
        institute_id: admin.institute_id,
        full_name: name,
        role: "parent",
        whatsapp_number: whatsapp,
        whatsapp_opt_in: optIn
      }
    });

    if (!profile.ok) {
      throw new HttpError(
        500,
        "Could not create parent contact: " + JSON.stringify(profile.json)
      );
    }

    return {
      id: profileId,
      role: "parent",
      whatsapp_number: whatsapp,
      whatsapp_opt_in: optIn,
      login_enabled: false
    };
  }

  // Existing email invitation flow for students and teachers
  const email = String(body.email || "").trim().toLowerCase();

  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 200) {
    throw new HttpError(400, "Invalid email");
  }

  const batchId = body.batch_id || null;

  if (batchId && !UUID.test(batchId)) {
    throw new HttpError(400, "Invalid batch");
  }

  if (role === "student" && batchId) {
    const batch = await sb(
      env,
      `/rest/v1/batches?id=eq.${batchId}&institute_id=eq.${admin.institute_id}&select=id`,
      { service: true }
    );

    if (!batch.ok || !batch.json?.length) {
      throw new HttpError(400, "Batch not found in your institute");
    }
  }

  let user = await findUserByEmail(env, email);

  if (user) {
    const existing = await sb(
      env,
      `/rest/v1/user_profile_links?auth_user_id=eq.${user.id}&select=profile_id`,
      { service: true }
    );

    if (!existing.ok) {
      throw new HttpError(500, "Could not verify existing profiles");
    }

    if (existing.json?.length) {
      const ids = existing.json.map(x => x.profile_id).join(",");

      const profiles = await sb(
        env,
        `/rest/v1/profiles?id=in.(${ids})&select=institute_id`,
        { service: true }
      );

      if (
        !profiles.ok ||
        profiles.json.length !== existing.json.length ||
        profiles.json.some(p => p.institute_id !== admin.institute_id)
      ) {
        throw new HttpError(403, "Account belongs to another institute");
      }
    }
  } else {
    const invite = await sb(env, "/auth/v1/invite", {
      method: "POST",
      service: true,
      body: { email, data: { full_name: name } }
    });

    if (!invite.ok || !invite.json?.id) {
      throw new HttpError(502, "Could not invite user");
    }

    user = invite.json;
  }

  const profileId = crypto.randomUUID();

  const profile = await sb(env, "/rest/v1/profiles", {
    method: "POST",
    service: true,
    prefer: "return=minimal",
    body: {
      id: profileId,
      institute_id: admin.institute_id,
      full_name: name,
      role
    }
  });

  if (!profile.ok) {
    throw new HttpError(500, "Could not create profile");
  }

  const mapping = await sb(env, "/rest/v1/user_profile_links", {
    method: "POST",
    service: true,
    prefer: "return=minimal",
    body: { auth_user_id: user.id, profile_id: profileId }
  });

  if (!mapping.ok) {
    await sb(env, `/rest/v1/profiles?id=eq.${profileId}`, {
      method: "DELETE",
      service: true
    });

    throw new HttpError(500, "Could not link profile to account");
  }

  if (role === "student") {
    const student = await sb(env, "/rest/v1/students", {
      method: "POST",
      service: true,
      prefer: "return=minimal",
      body: {
        profile_id: profileId,
        institute_id: admin.institute_id,
        batch_id: batchId,
        admission_number: body.admission_number
          ? String(body.admission_number).trim().slice(0, 50)
          : null
      }
    });

    if (!student.ok) {
      await sb(env, `/rest/v1/user_profile_links?profile_id=eq.${profileId}`, {
        method: "DELETE",
        service: true
      });

      await sb(env, `/rest/v1/profiles?id=eq.${profileId}`, {
        method: "DELETE",
        service: true
      });

      throw new HttpError(
        500,
        "Could not create student record: " + JSON.stringify(student.json)
      );
    }
  }

  return { id: profileId, auth_user_id: user.id, role };
}
  

  if (!profile.ok) throw new HttpError(500, "Could not create profile");

  const mapping = await sb(env, "/rest/v1/user_profile_links", {
    method: "POST",
    service: true,
    prefer: "return=minimal",
    body: { auth_user_id: user.id, profile_id: profileId }
  });

  if (!mapping.ok) {
    await sb(env, `/rest/v1/profiles?id=eq.${profileId}`, {
      method: "DELETE",
      service: true
    });
    throw new HttpError(500, "Could not link profile to account");
  }

  if (role === "student") {
    const student = await sb(env, "/rest/v1/students", {
      method: "POST",
      service: true,
      prefer: "return=minimal",
      body: {
        profile_id: profileId,
        institute_id: admin.institute_id,
        batch_id: batchId,
        admission_number: body.admission_number
          ? String(body.admission_number).trim().slice(0, 50)
          : null
      }
    });

    if (!student.ok) {
      await sb(env, `/rest/v1/user_profile_links?profile_id=eq.${profileId}`, {
        method: "DELETE",
        service: true
      });
      await sb(env, `/rest/v1/profiles?id=eq.${profileId}`, {
        method: "DELETE",
        service: true
      });
      throw new HttpError(
  500,
  "Could not create student record: " + JSON.stringify(student.json)
);
    }
  }

  return { id: profileId, auth_user_id: user.id, role };
}

async function selectProfile(env, auth, body) {
  const profileId = String(body.profile_id || "");

  if (!UUID.test(profileId)) throw new HttpError(400, "Invalid profile ID");

  const mapping = await sb(
    env,
    `/rest/v1/user_profile_links?auth_user_id=eq.${auth.userId}&profile_id=eq.${profileId}&select=profile_id`,
    { service: true }
  );

  if (!mapping.ok || !mapping.json?.length) {
    throw new HttpError(403, "This profile is not linked to your account");
  }

  const profile = await sb(
    env,
    `/rest/v1/profiles?id=eq.${profileId}&select=id,institute_id,full_name,role`,
    { service: true }
  );

  if (!profile.ok || !profile.json?.length) {
    throw new HttpError(404, "Profile not found");
  }

  const session = await sb(env, "/rest/v1/active_profile_sessions?on_conflict=session_id", {
    method: "POST",
    service: true,
    prefer: "resolution=merge-duplicates,return=minimal",
    body: {
      session_id: auth.sessionId,
      auth_user_id: auth.userId,
      profile_id: profileId,
      updated_at: new Date().toISOString()
    }
  });

  if (!session.ok) throw new HttpError(500, "Could not activate profile");

  return profile.json[0];
}

/* ---------------- USER DELETE ---------------- */

async function deleteUserProfile(env, admin, profileId) {
  if (!UUID.test(profileId || "")) {
    throw new HttpError(400, "Invalid profile ID");
  }

  const result = await sb(
    env,
    "/rest/v1/rpc/admin_delete_profile",
    {
      method: "POST",
      service: true,
      body: {
        p_profile_id: profileId,
        p_institute_id: admin.institute_id
      }
    }
  );

  if (!result.ok) {
    const message =
      result.json?.message ||
      result.json?.details ||
      "Could not safely delete profile";

    throw new HttpError(409, message);
  }

  const authIds = result.json?.auth_user_ids || [];
  const deletedAccounts = [];

  for (const authId of authIds) {
    const remaining = await sb(
      env,
      `/rest/v1/user_profile_links?auth_user_id=eq.${authId}&select=profile_id`,
      { service: true }
    );

    if (!remaining.ok) {
      throw new HttpError(
        500,
        "Profile deleted, but remaining account links could not be checked"
      );
    }

    if (!remaining.json?.length) {
      const deleted = await sb(
        env,
        `/auth/v1/admin/users/${authId}`,
        {
          method: "DELETE",
          service: true
        }
      );

      if (!deleted.ok) {
        throw new HttpError(
          502,
          "Profile deleted, but login account deletion failed"
        );
      }

      deletedAccounts.push(authId);
    }
  }

  return {
    id: profileId,
    deleted: true,
    deletedAccounts
  };
}

/* ---------------- MANAGEMENT MODULES ---------------- */

const MODULES = {
  fees: {
    table: "fees",
    order: "created_at.desc"
  },
  expenses: {
    table: "expenses",
    order: "expense_date.desc"
  },
  events: {
    table: "events",
    order: "event_date.desc"
  }
};

function cleanModuleBody(module, body, partial = false) {
  const fields = {
    fees: ["student_id", "amount", "due_date"],
    expenses: ["title", "category", "amount", "expense_date", "description"],
    events: ["title", "description", "event_date", "event_time", "venue", "poster_url"]
  };

  const required = {
    fees: ["student_id", "amount"],
    expenses: ["title", "category", "amount", "expense_date"],
    events: ["title", "event_date"]
  };

  const data = {};

  for (const field of fields[module]) {
    if (body[field] !== undefined) data[field] = body[field];
  }

  if (!partial) {
    for (const field of required[module]) {
      if (data[field] === undefined || data[field] === null || data[field] === "") {
        throw new HttpError(400, `${field} is required`);
      }
    }
  }

  if (module === "fees") {
    if (data.student_id && !UUID.test(data.student_id)) {
      throw new HttpError(400, "Invalid student ID");
    }

    if (
      data.amount !== undefined &&
      (!Number.isFinite(Number(data.amount)) || Number(data.amount) <= 0)
    ) {
      throw new HttpError(400, "Invalid fee amount");
    }

    if (data.amount !== undefined) data.amount = Number(data.amount);
  }

  if (module === "expenses") {
    if (
      data.amount !== undefined &&
      (!Number.isFinite(Number(data.amount)) || Number(data.amount) <= 0)
    ) {
      throw new HttpError(400, "Invalid expense amount");
    }

    if (data.amount !== undefined) data.amount = Number(data.amount);
  }

  if (
    module === "events" &&
    data.poster_url &&
    !/^https?:\/\//i.test(data.poster_url)
  ) {
    throw new HttpError(400, "Invalid poster URL");
  }

  return data;
}

async function verifyStudent(env, admin, studentId) {
  const result = await sb(
    env,
    `/rest/v1/students?id=eq.${studentId}&institute_id=eq.${admin.institute_id}&select=id`,
    { service: true }
  );

  if (!result.ok || !result.json?.length) {
    throw new HttpError(400, "Student not found in your institute");
  }
}

async function listModule(env, admin, module) {
  const config = MODULES[module];

  const result = await sb(
    env,
    `/rest/v1/${config.table}?institute_id=eq.${admin.institute_id}&select=*&order=${config.order}`,
    { service: true }
  );

  if (!result.ok) throw new HttpError(500, `Could not load ${module}`);

  return result.json || [];
}

async function createModule(env, admin, module, body) {
  const config = MODULES[module];
  const data = cleanModuleBody(module, body);

  if (module === "fees") {
    await verifyStudent(env, admin, data.student_id);
  }

  const result = await sb(env, `/rest/v1/${config.table}`, {
    method: "POST",
    service: true,
    prefer: "return=representation",
    body: {
      ...data,
      institute_id: admin.institute_id
    }
  });

  if (!result.ok) throw new HttpError(500, `Could not create ${module}`);

  return result.json?.[0] || { created: true };
}

async function updateModule(env, admin, module, id, body) {
  if (!UUID.test(id || "")) {
    throw new HttpError(400, "Invalid record ID");
  }

  const config = MODULES[module];
  const data = cleanModuleBody(module, body, true);

  if (!Object.keys(data).length) {
    throw new HttpError(400, "No valid fields to update");
  }

  if (module === "fees" && data.student_id) {
    await verifyStudent(env, admin, data.student_id);
  }

  const result = await sb(
    env,
    `/rest/v1/${config.table}?id=eq.${id}&institute_id=eq.${admin.institute_id}`,
    {
      method: "PATCH",
      service: true,
      prefer: "return=representation",
      body: data
    }
  );

  if (!result.ok) throw new HttpError(500, `Could not update ${module}`);
  if (!result.json?.length) throw new HttpError(404, "Record not found");

  return result.json[0];
}

async function deleteModule(env, admin, module, id) {
  if (!UUID.test(id || "")) {
    throw new HttpError(400, "Invalid record ID");
  }

  const config = MODULES[module];

  const result = await sb(
    env,
    `/rest/v1/${config.table}?id=eq.${id}&institute_id=eq.${admin.institute_id}`,
    {
      method: "DELETE",
      service: true,
      prefer: "return=representation"
    }
  );

  if (!result.ok) throw new HttpError(500, `Could not delete ${module}`);
  if (!result.json?.length) throw new HttpError(404, "Record not found");

  return { id, deleted: true };
}


/* ---------------- SCOPING HELPERS (students, parents, exams, results) ---------------- */

const inList = ids => `in.(${ids.join(",")})`;
const detail = r => r?.json?.message || r?.json?.details || r?.json?.hint || "";

async function restGet(env, path, what) {
  const r = await sb(env, path, { service: true });
  if (!r.ok) {
    throw new HttpError(500, `Could not load ${what}${detail(r) ? ": " + detail(r) : ""}`);
  }
  return r.json || [];
}

async function insertRow(env, table, row, instituteId) {
  let r = await sb(env, `/rest/v1/${table}`, {
    method: "POST",
    service: true,
    prefer: "return=representation",
    body: { ...row, institute_id: instituteId }
  });
  if (!r.ok && /institute_id/i.test(detail(r))) {
    r = await sb(env, `/rest/v1/${table}`, {
      method: "POST",
      service: true,
      prefer: "return=representation",
      body: row
    });
  }
  if (!r.ok) {
    throw new HttpError(500, `Could not save ${table}${detail(r) ? ": " + detail(r) : ""}`);
  }
  return r.json?.[0] || { created: true };
}

async function teacherBatchIds(env, p) {
  const rows = await restGet(
    env,
    `/rest/v1/teacher_batch_assignments?teacher_profile_id=eq.${p.id}&select=batch_id`,
    "assigned batches"
  );
  return rows.map(x => x.batch_id).filter(Boolean);
}

async function childStudentIds(env, p) {
  const rows = await restGet(
    env,
    `/rest/v1/parent_student_links?parent_profile_id=eq.${p.id}&select=student_id`,
    "linked children"
  );
  return rows.map(x => x.student_id).filter(Boolean);
}

// null = admin (everything in the institute); otherwise an array of student ids this profile may see
async function visibleStudentIds(env, p) {
  if (p.role === "admin") return null;

  if (p.role === "student") {
    const rows = await restGet(
      env,
      `/rest/v1/students?profile_id=eq.${p.id}&institute_id=eq.${p.institute_id}&select=id`,
      "student record"
    );
    return rows.map(x => x.id);
  }

  if (p.role === "parent") return childStudentIds(env, p);

  if (p.role === "teacher") {
    const batches = await teacherBatchIds(env, p);
    if (!batches.length) return [];
    const rows = await restGet(
      env,
      `/rest/v1/students?institute_id=eq.${p.institute_id}&batch_id=${inList(batches)}&select=id`,
      "students"
    );
    return rows.map(x => x.id);
  }

  return [];
}

// null = admin (all batches in the institute); otherwise an array of batch ids
async function visibleBatchIds(env, p) {
  if (p.role === "admin") return null;
  if (p.role === "teacher") return teacherBatchIds(env, p);

  const ids = await visibleStudentIds(env, p);
  if (!ids.length) return [];
  const rows = await restGet(
    env,
    `/rest/v1/students?institute_id=eq.${p.institute_id}&id=${inList(ids)}&select=batch_id`,
    "batches"
  );
  return [...new Set(rows.map(x => x.batch_id).filter(Boolean))];
}


async function listBatches(env, p) {
  if (p.role === "teacher") {
    const ids = await teacherBatchIds(env, p);
    if (!ids.length) return [];

    return restGet(
      env,
      `/rest/v1/batches?institute_id=eq.${p.institute_id}&id=${inList(ids)}&select=id,name&order=name.asc`,
      "assigned batches"
    );
  }

  return restGet(
    env,
    `/rest/v1/batches?institute_id=eq.${p.institute_id}&select=id,name&order=name.asc`,
    "batches"
  );
}



async function createBatch(env, admin, body) {
  const name = String(body.name || "").trim();
  if (name.length < 2 || name.length > 100) {
    throw new HttpError(400, "Batch name must be 2-100 characters");
  }
  return insertRow(env, "batches", { name }, admin.institute_id);
}

async function listStudents(env, p) {
  const ids = await visibleStudentIds(env, p);
  if (ids && !ids.length) return [];

  let path =
    `/rest/v1/students?institute_id=eq.${p.institute_id}` +
    `&select=id,profile_id,batch_id,admission_number,profiles:profile_id(full_name)`;
  if (ids) path += `&id=${inList(ids)}`;

  return restGet(env, path, "students");
}

async function listScoped(env, p, table, order) {
  const ids = await visibleStudentIds(env, p);
  if (ids && !ids.length) return [];

  let path = `/rest/v1/${table}?institute_id=eq.${p.institute_id}&select=*&order=${order}`;
  if (ids) path += `&student_id=${inList(ids)}`;

  return restGet(env, path, table);
}

async function listPayments(env, admin, feeId) {
  if (!UUID.test(feeId || "")) throw new HttpError(400, "Invalid fee ID");
  return restGet(
    env,
    `/rest/v1/fee_payments?fee_id=eq.${feeId}&institute_id=eq.${admin.institute_id}&select=*&order=payment_date.desc`,
    "payments"
  );
}

async function listParents(env, admin) {
  const parents = await restGet(
    env,
    `/rest/v1/profiles?institute_id=eq.${admin.institute_id}&role=eq.parent&select=id,full_name,whatsapp_number,whatsapp_opt_in&order=full_name.asc`,
    "parents"
  );

  if (!parents.length) return [];

  const links = await restGet(
    env,
    `/rest/v1/parent_student_links?parent_profile_id=${inList(parents.map(x => x.id))}&select=parent_profile_id,student_id`,
    "parent links"
  );

  return parents.map(x => ({
    id: x.id,
    full_name: x.full_name,
    whatsapp_number: x.whatsapp_number,
    whatsapp_opt_in: x.whatsapp_opt_in,
    student_ids: links
      .filter(l => l.parent_profile_id === x.id)
      .map(l => l.student_id)
  }));
}
async function listTeachers(env, admin) {
  const teachers = await restGet(
    env,
    `/rest/v1/profiles?institute_id=eq.${admin.institute_id}&role=eq.teacher&select=id,full_name&order=full_name.asc`,
    "teachers"
  );

  if (!teachers.length) return [];

  const assignments = await restGet(
    env,
    `/rest/v1/teacher_batch_assignments?institute_id=eq.${admin.institute_id}&select=teacher_profile_id,batch_id`,
    "teacher assignments"
  );

  const batches = await listBatches(env, admin);

  return teachers.map(teacher => ({
    ...teacher,
    batch_ids: assignments
      .filter(a => a.teacher_profile_id === teacher.id)
      .map(a => a.batch_id),
    batches: batches.filter(batch =>
      assignments.some(a =>
        a.teacher_profile_id === teacher.id &&
        a.batch_id === batch.id
      )
    )
  }));
}

async function assignTeacherBatch(env, admin, body) {
  const teacherId = String(body.teacher_profile_id || "");
  const batchId = String(body.batch_id || "");

  if (!UUID.test(teacherId) || !UUID.test(batchId)) {
    throw new HttpError(400, "Choose a valid teacher and batch");
  }

  const teacher = await restGet(
    env,
    `/rest/v1/profiles?id=eq.${teacherId}&institute_id=eq.${admin.institute_id}&role=eq.teacher&select=id`,
    "teacher"
  );

  if (!teacher.length) {
    throw new HttpError(404, "Teacher not found");
  }

  const batch = await restGet(
    env,
    `/rest/v1/batches?id=eq.${batchId}&institute_id=eq.${admin.institute_id}&select=id`,
    "batch"
  );

  if (!batch.length) {
    throw new HttpError(404, "Batch not found");
  }

  const existing = await restGet(
    env,
    `/rest/v1/teacher_batch_assignments?institute_id=eq.${admin.institute_id}&teacher_profile_id=eq.${teacherId}&batch_id=eq.${batchId}&select=id`,
    "assignment"
  );

  if (existing.length) return { assigned: true };

  await insertRow(
    env,
    "teacher_batch_assignments",
    { teacher_profile_id: teacherId, batch_id: batchId },
    admin.institute_id
  );

  return { assigned: true };
}

async function removeTeacherBatch(env, admin, params) {
  const teacherId = params.get("teacher_profile_id");
  const batchId = params.get("batch_id");

  if (!UUID.test(teacherId || "") || !UUID.test(batchId || "")) {
    throw new HttpError(400, "Invalid teacher or batch");
  }

  const result = await sb(
    env,
    `/rest/v1/teacher_batch_assignments?institute_id=eq.${admin.institute_id}&teacher_profile_id=eq.${teacherId}&batch_id=eq.${batchId}`,
    { method: "DELETE", service: true }
  );

  if (!result.ok) {
    throw new HttpError(500, "Could not remove teacher assignment");
  }

  return { removed: true };
}
async function checkParentAndStudent(env, admin, body) {
  const parentId = String(body.parent_profile_id || "");
  const studentId = String(body.student_id || "");

  if (!UUID.test(parentId) || !UUID.test(studentId)) {
    throw new HttpError(400, "Choose a parent and a student");
  }

  const parent = await restGet(
    env,
    `/rest/v1/profiles?id=eq.${parentId}&institute_id=eq.${admin.institute_id}&role=eq.parent&select=id`,
    "parent"
  );
  if (!parent.length) throw new HttpError(400, "Parent not found in your institute");

  await verifyStudent(env, admin, studentId);

  return { parentId, studentId };
}

async function linkParent(env, admin, body) {
  const { parentId, studentId } = await checkParentAndStudent(env, admin, body);

  const existing = await restGet(
    env,
    `/rest/v1/parent_student_links?parent_profile_id=eq.${parentId}&student_id=eq.${studentId}&select=student_id`,
    "parent links"
  );
  if (existing.length) return { parent_profile_id: parentId, student_id: studentId, linked: true };

  await insertRow(
    env,
    "parent_student_links",
    { parent_profile_id: parentId, student_id: studentId },
    admin.institute_id
  );

  return { parent_profile_id: parentId, student_id: studentId, linked: true };
}

async function unlinkParent(env, admin, query) {
  const { parentId, studentId } = await checkParentAndStudent(env, admin, {
    parent_profile_id: query.get("parent_profile_id"),
    student_id: query.get("student_id")
  });

  const r = await sb(
    env,
    `/rest/v1/parent_student_links?parent_profile_id=eq.${parentId}&student_id=eq.${studentId}`,
    { method: "DELETE", service: true }
  );
  if (!r.ok) throw new HttpError(500, `Could not unlink${detail(r) ? ": " + detail(r) : ""}`);

  return { parent_profile_id: parentId, student_id: studentId, linked: false };
}

/* ---------------- EXAMS AND RESULTS ---------------- */

async function assertBatchAccess(env, p, batchId) {
  if (!UUID.test(batchId || "")) throw new HttpError(400, "Choose a valid batch");

  const batch = await restGet(
    env,
    `/rest/v1/batches?id=eq.${batchId}&institute_id=eq.${p.institute_id}&select=id`,
    "batch"
  );
  if (!batch.length) throw new HttpError(400, "Batch not found in your institute");

  if (p.role === "teacher") {
    const mine = await teacherBatchIds(env, p);
    if (!mine.includes(batchId)) {
      throw new HttpError(403, "You are not assigned to this batch");
    }
  } else if (p.role !== "admin") {
    throw new HttpError(403, "Not allowed");
  }
}

function cleanExam(body, partial = false) {
  const data = {};
  for (const field of ["batch_id", "title", "subject", "exam_date", "total_marks"]) {
    if (body[field] !== undefined) data[field] = body[field];
  }

  if (!partial) {
    for (const field of ["batch_id", "title", "exam_date", "total_marks"]) {
      if (data[field] === undefined || data[field] === null || data[field] === "") {
        throw new HttpError(400, `${field} is required`);
      }
    }
  }

  if (data.title !== undefined) {
    data.title = String(data.title).trim();
    if (data.title.length < 2 || data.title.length > 150) {
      throw new HttpError(400, "Exam title must be 2-150 characters");
    }
  }

  if (data.subject !== undefined) {
    data.subject = data.subject ? String(data.subject).trim().slice(0, 100) : null;
  }

  if (data.total_marks !== undefined) {
    const total = Number(data.total_marks);
    if (!Number.isFinite(total) || total <= 0) throw new HttpError(400, "Invalid total marks");
    data.total_marks = total;
  }

  return data;
}

async function createExam(env, p, body) {
  const data = cleanExam(body);
  await assertBatchAccess(env, p, data.batch_id);
  return insertRow(env, "exams", data, p.institute_id);
}

async function getExam(env, p, id) {
  if (!UUID.test(id || "")) throw new HttpError(400, "Invalid exam ID");
  const rows = await restGet(
    env,
    `/rest/v1/exams?id=eq.${id}&institute_id=eq.${p.institute_id}&select=*`,
    "exam"
  );
  if (!rows.length) throw new HttpError(404, "Exam not found");
  return rows[0];
}

async function updateExam(env, p, id, body) {
  const exam = await getExam(env, p, id);
  await assertBatchAccess(env, p, exam.batch_id);

  const data = cleanExam(body, true);
  if (data.batch_id && data.batch_id !== exam.batch_id) {
    await assertBatchAccess(env, p, data.batch_id);
  }
  if (!Object.keys(data).length) throw new HttpError(400, "No valid fields to update");

  const r = await sb(env, `/rest/v1/exams?id=eq.${id}&institute_id=eq.${p.institute_id}`, {
    method: "PATCH",
    service: true,
    prefer: "return=representation",
    body: data
  });
  if (!r.ok) throw new HttpError(500, `Could not update exam${detail(r) ? ": " + detail(r) : ""}`);

  return r.json?.[0] || { id };
}

async function deleteExam(env, admin, id) {
  await getExam(env, admin, id);

  const r = await sb(env, `/rest/v1/exams?id=eq.${id}&institute_id=eq.${admin.institute_id}`, {
    method: "DELETE",
    service: true,
    prefer: "return=representation"
  });
  if (!r.ok) {
    throw new HttpError(
      409,
      `Could not delete exam (delete its results first)${detail(r) ? ": " + detail(r) : ""}`
    );
  }

  return { id, deleted: true };
}

async function listExams(env, p) {
  const batches = await visibleBatchIds(env, p);
  if (batches && !batches.length) return [];

  let path = `/rest/v1/exams?institute_id=eq.${p.institute_id}&select=*&order=exam_date.desc`;
  if (batches) path += `&batch_id=${inList(batches)}`;

  return restGet(env, path, "exams");
}

async function listResults(env, p, examId) {
  const exams = await restGet(
    env,
    `/rest/v1/exams?institute_id=eq.${p.institute_id}&select=id`,
    "exams"
  );
  let examIds = exams.map(x => x.id);

  if (examId) {
    if (!UUID.test(examId)) throw new HttpError(400, "Invalid exam ID");
    examIds = examIds.filter(x => x === examId);
  }
  if (!examIds.length) return [];

  const students = await visibleStudentIds(env, p);
  if (students && !students.length) return [];

  let path = `/rest/v1/results?select=*&exam_id=${inList(examIds)}`;
  if (students) path += `&student_id=${inList(students)}`;

  return restGet(env, path, "results");
}

async function saveResult(env, p, body) {
  const exam = await getExam(env, p, String(body.exam_id || ""));
  await assertBatchAccess(env, p, exam.batch_id);

  const studentId = String(body.student_id || "");
  if (!UUID.test(studentId)) throw new HttpError(400, "Invalid student ID");

  const student = await restGet(
    env,
    `/rest/v1/students?id=eq.${studentId}&institute_id=eq.${p.institute_id}&select=id,batch_id`,
    "student"
  );
  if (!student.length) throw new HttpError(400, "Student not found in your institute");
  if (student[0].batch_id !== exam.batch_id) {
    throw new HttpError(400, "This student is not in the exam's batch");
  }

  const marks = Number(body.marks_obtained);
  if (body.marks_obtained === "" || body.marks_obtained === null || !Number.isFinite(marks) || marks < 0) {
    throw new HttpError(400, "Enter valid marks");
  }
  if (exam.total_marks !== null && exam.total_marks !== undefined && marks > Number(exam.total_marks)) {
    throw new HttpError(400, `Marks cannot be more than ${exam.total_marks}`);
  }

  const existing = await restGet(
    env,
    `/rest/v1/results?exam_id=eq.${exam.id}&student_id=eq.${studentId}&select=exam_id`,
    "results"
  );

  if (existing.length) {
    const r = await sb(env, `/rest/v1/results?exam_id=eq.${exam.id}&student_id=eq.${studentId}`, {
      method: "PATCH",
      service: true,
      prefer: "return=representation",
      body: { marks_obtained: marks }
    });
    if (!r.ok) throw new HttpError(500, `Could not update result${detail(r) ? ": " + detail(r) : ""}`);
    return r.json?.[0] || { exam_id: exam.id, student_id: studentId, marks_obtained: marks };
  }

  return insertRow(
    env,
    "results",
    { exam_id: exam.id, student_id: studentId, marks_obtained: marks },
    p.institute_id
  );
}

/* ---------------- FEE PAYMENT HISTORY ---------------- */
async function addPayment(env, admin, feeId, body) {
  if (!UUID.test(feeId || "")) {
    throw new HttpError(400, "Invalid fee ID");
  }

  const amount = Number(body.amount);

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new HttpError(400, "Enter a valid payment amount");
  }

  const result = await sb(env, "/rest/v1/rpc/admin_record_fee_payment", {
    method: "POST",
    service: true,
    body: {
      p_fee_id: feeId,
      p_institute_id: admin.institute_id,
      p_amount: amount,
      p_payment_date: body.payment_date || new Date().toISOString(),
      p_payment_method: body.payment_method || "other",
      p_reference_number: body.reference_number || null,
      p_received_by: admin.id
    }
  });

  if (!result.ok) {
    const message =
      result.json?.message ||
      result.json?.details ||
      "Could not save payment";

    throw new HttpError(400, message);
  }

  return result.json;
}
/* ---------------- GEMINI AI HELPER ---------------- */

async function askGemini(env, message, profile) {
  const apiKey = val(env, "GEMINI_API_KEY");

  if (!apiKey) {
    throw new HttpError(503, "AI service is not configured");
  }

  const question = String(message || "").trim();

  if (!question || question.length > 2000) {
    throw new HttpError(400, "Message must be 1-2000 characters");
  }

    const requestBody = {
    systemInstruction: {
      parts: [{
        text: "You are the helpful AI assistant inside a coaching management system. Help with general questions about education and using the system. Do not claim to access student records or attendance unless verified data is explicitly provided. Never reveal private information."
      }]
    },
    contents: [{
      role: "user",
      parts: [{ text: question }]
    }],
    generationConfig: {
      maxOutputTokens: 500
    }
  };

  let response;

  for (let attempt = 0; attempt < 3; attempt++) {
    response = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        body: JSON.stringify(requestBody)
      }
    );

    if (
      response.ok ||
      ![429, 500, 502, 503, 504].includes(response.status) ||
      attempt === 2
    ) {
      break;
    }

    await new Promise(resolve =>
      setTimeout(resolve, 1000 * (2 ** attempt))
    );
  }

const responseText = await response.text();
let result = {};

try {
  result = responseText ? JSON.parse(responseText) : {};
} catch {
  result = {};
}

if (!response.ok) {
  const apiMessage =
    result?.error?.message || "Gemini returned an unreadable error response";

  throw new HttpError(
    502,
    `Gemini API error (${response.status}): ${apiMessage}`
  );
}
  const answer = result.candidates?.[0]?.content?.parts
    ?.map(part => part.text || "")
    .join("")
    .trim();

  if (!answer) {
    throw new HttpError(502, "AI could not generate a response");
  }

  return answer;
}

/* ---------------- ATTENDANCE HELPERS ---------------- */

function validAttendanceDate(value) {
  const date = String(value || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;

  const parsed = new Date(date + "T00:00:00Z");
  return !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === date;
}

const ATTENDANCE_STATUSES = new Set(["present", "absent", "na"]);
const LEGACY_ATTENDANCE_STATUSES = new Set(["late", "leave"]); // old data only; kept if unchanged

function cleanSubject(value) {
  const subject = String(value || "").trim();
  if (subject.length > 80) throw new HttpError(400, "Subject name is too long");
  return subject;
}

function assertNotFarFuture(date) {
  const limit = new Date(Date.now() + 36 * 3600 * 1000).toISOString().slice(0, 10);
  if (date > limit) throw new HttpError(400, "Attendance cannot be marked for a future date");
}

function studentDisplayName(s) {
  return s.profiles?.full_name || s.full_name || s.admission_number || "Student";
}

async function getAttendance(env, profile, batchId, date, subjectInput) {
  await assertBatchAccess(env, profile, batchId);

  if (!validAttendanceDate(date)) {
    throw new HttpError(400, "Invalid attendance date");
  }
  const subject = cleanSubject(subjectInput);

  const students = await restGet(
    env,
    `/rest/v1/students?institute_id=eq.${profile.institute_id}&batch_id=eq.${batchId}&select=id,profile_id,admission_number,full_name,profiles:profile_id(full_name)&order=admission_number.asc`,
    "attendance students"
  );

  const attendance = await restGet(
    env,
    `/rest/v1/attendance?institute_id=eq.${profile.institute_id}&batch_id=eq.${batchId}&attendance_date=eq.${date}&subject=eq.${encodeURIComponent(subject)}&select=id,student_id,status,state,updated_at`,
    "attendance records"
  );

  return students.map(student => {
    const row = attendance.find(r => r.student_id === student.id);
    return {
      ...student,
      attendance: row?.status || null,
      state: row?.state || null,
      updated_at: row?.updated_at || null
    };
  });
}

// body: { batch_id, attendance_date, subject?, finalize? (default true), allow_unmarked?, records: [{student_id, status|null}] }
async function saveAttendance(env, profile, body) {
  const batchId = String(body.batch_id || "");
  const date = String(body.attendance_date || "");
  const records = body.records;
  const finalize = body.finalize !== false;

  await assertBatchAccess(env, profile, batchId);

  if (!validAttendanceDate(date)) {
    throw new HttpError(400, "Invalid attendance date");
  }
  assertNotFarFuture(date);
  const subject = cleanSubject(body.subject);

  if (!Array.isArray(records) || records.length === 0) {
    throw new HttpError(400, "Attendance records are required");
  }

  const seen = new Set();
  for (const record of records) {
    if (!UUID.test(record.student_id || "")) {
      throw new HttpError(400, "Invalid student ID");
    }
    if (seen.has(record.student_id)) {
      throw new HttpError(400, "Duplicate student in attendance");
    }
    seen.add(record.student_id);
    record.status = record.status ? String(record.status) : null; // null = unmarked
  }

  const students = await restGet(
    env,
    `/rest/v1/students?institute_id=eq.${profile.institute_id}&batch_id=eq.${batchId}&id=${inList([...seen])}&select=id`,
    "batch students"
  );
  if (students.length !== seen.size) {
    throw new HttpError(400, "One or more students do not belong to this batch");
  }

  const existing = await restGet(
    env,
    `/rest/v1/attendance?institute_id=eq.${profile.institute_id}&batch_id=eq.${batchId}&attendance_date=eq.${date}&subject=eq.${encodeURIComponent(subject)}&student_id=${inList([...seen])}&select=id,student_id,status,state`,
    "existing attendance"
  );
  const existingByStudent = new Map(existing.map(r => [r.student_id, r]));

  for (const record of records) {
    if (record.status === null) continue;
    const old = existingByStudent.get(record.student_id);
    const unchangedLegacy = old && old.status === record.status && LEGACY_ATTENDANCE_STATUSES.has(record.status);
    if (!ATTENDANCE_STATUSES.has(record.status) && !unchangedLegacy) {
      throw new HttpError(400, "Invalid attendance status");
    }
  }

  const unmarked = records.filter(r => r.status === null).length;
  if (finalize && unmarked > 0 && body.allow_unmarked !== true) {
    throw new HttpError(409, `${unmarked} student(s) are still unmarked. Mark them or confirm to submit anyway.`);
  }

  // A draft save must never overwrite attendance that was already submitted.
  let skippedFinal = 0;
  const work = finalize ? records : records.filter(r => {
    const old = existingByStudent.get(r.student_id);
    if (old && old.state === "final") { skippedFinal += 1; return false; }
    return true;
  });

  const toSave = work.filter(r => r.status !== null).map(r => ({
    student_id: r.student_id,
    batch_id: batchId,
    institute_id: profile.institute_id,
    attendance_date: date,
    subject,
    status: r.status,
    state: finalize ? "final" : "draft",
    marked_by: profile.id,
    updated_by: profile.id
  }));
  const toClear = work.filter(r => r.status === null && existingByStudent.has(r.student_id))
    .map(r => existingByStudent.get(r.student_id).id);

  // One request = one database transaction, so a failed save changes nothing.
  if (toSave.length) {
    const result = await sb(
      env,
      "/rest/v1/attendance?on_conflict=student_id,attendance_date,subject",
      {
        method: "POST",
        service: true,
        prefer: "resolution=merge-duplicates,return=minimal",
        body: toSave
      }
    );
    if (!result.ok) {
      throw new HttpError(500, "Could not save attendance" + (detail(result) ? ": " + detail(result) : ""));
    }
  }

  if (toClear.length) {
    const cleared = await sb(env, `/rest/v1/attendance?id=${inList(toClear)}&institute_id=eq.${profile.institute_id}`, {
      method: "DELETE",
      service: true
    });
    if (!cleared.ok) {
      throw new HttpError(500, "Saved, but could not clear some entries. Save again to retry." + (detail(cleared) ? " " + detail(cleared) : ""));
    }
  }

  return {
    saved: toSave.length,
    cleared: toClear.length,
    unmarked,
    skipped_final: skippedFinal,
    state: finalize ? "final" : "draft"
  };
}

async function accessibleBatchFilter(env, profile, batchId) {
  if (batchId) {
    await assertBatchAccess(env, profile, batchId);
    return [batchId];
  }
  return visibleBatchIds(env, profile); // null = every batch (admin)
}

async function fetchAllRows(env, basePath, what) {
  const rows = [];
  for (let page = 0; page < 20; page++) {
    const chunk = await restGet(env, `${basePath}&limit=1000&offset=${page * 1000}`, what);
    rows.push(...chunk);
    if (chunk.length < 1000) break;
  }
  return rows;
}

// GET /api/attendance/report?from=&to=&batch_id=&subject=&student_id=
async function attendanceReport(env, profile, query) {
  const from = query.get("from");
  const to = query.get("to");
  if (!validAttendanceDate(from) || !validAttendanceDate(to) || from > to) {
    throw new HttpError(400, "Choose a valid date range");
  }
  if ((new Date(to) - new Date(from)) / 86400000 > 366) {
    throw new HttpError(400, "Date range cannot be longer than one year");
  }
  const batchIds = await accessibleBatchFilter(env, profile, query.get("batch_id"));
  if (batchIds && !batchIds.length) return { total: summarizeEmpty(), by_student: [], by_batch: [], by_date: [] };

  const studentId = query.get("student_id");
  if (studentId && !UUID.test(studentId)) throw new HttpError(400, "Invalid student ID");

  let studentPath = `/rest/v1/students?institute_id=eq.${profile.institute_id}&select=id,batch_id,admission_number,full_name,profiles:profile_id(full_name)&order=admission_number.asc`;
  if (batchIds) studentPath += `&batch_id=${inList(batchIds)}`;
  if (studentId) studentPath += `&id=eq.${studentId}`;
  const students = (await fetchAllRows(env, studentPath, "students")).map(s => ({
    id: s.id, batch_id: s.batch_id, admission_number: s.admission_number, name: studentDisplayName(s)
  }));

  let path = `/rest/v1/attendance?institute_id=eq.${profile.institute_id}&state=eq.final&attendance_date=gte.${from}&attendance_date=lte.${to}&select=student_id,batch_id,attendance_date,status`;
  if (batchIds) path += `&batch_id=${inList(batchIds)}`;
  if (studentId) path += `&student_id=eq.${studentId}`;
  if (query.get("subject") !== null && query.get("subject") !== "") {
    path += `&subject=eq.${encodeURIComponent(cleanSubject(query.get("subject")))}`;
  }
  const rows = await fetchAllRows(env, path, "attendance report");
  return summarizeAttendance(rows, students);
}

function summarizeEmpty() {
  return summarizeAttendance([], []).total;
}

// GET /api/attendance/pending?date=  -> batches where not every student has submitted attendance
async function pendingAttendance(env, profile, date) {
  if (!validAttendanceDate(date)) throw new HttpError(400, "Invalid attendance date");
  const batchIds = await accessibleBatchFilter(env, profile, null);
  if (batchIds && !batchIds.length) return [];

  let batchPath = `/rest/v1/batches?institute_id=eq.${profile.institute_id}&select=id,name&order=name.asc`;
  if (batchIds) batchPath += `&id=${inList(batchIds)}`;
  const batches = await restGet(env, batchPath, "batches");
  if (!batches.length) return [];

  const students = await fetchAllRows(
    env,
    `/rest/v1/students?institute_id=eq.${profile.institute_id}&batch_id=${inList(batches.map(b => b.id))}&select=id,batch_id`,
    "students"
  );
  const rows = await fetchAllRows(
    env,
    `/rest/v1/attendance?institute_id=eq.${profile.institute_id}&attendance_date=eq.${date}&state=eq.final&batch_id=${inList(batches.map(b => b.id))}&select=student_id,batch_id`,
    "attendance"
  );
  const markedStudents = new Set(rows.map(r => r.student_id));

  return batches
    .map(b => {
      const mine = students.filter(s => s.batch_id === b.id);
      const marked = mine.filter(s => markedStudents.has(s.id)).length;
      return { batch_id: b.id, name: b.name, total: mine.length, marked };
    })
    .filter(b => b.total > 0 && b.marked < b.total);
}

// GET /api/attendance/audit?batch_id=&date=  (admin only; enforced by caller)
async function attendanceAudit(env, profile, query) {
  const batchId = query.get("batch_id");
  const date = query.get("date");
  await assertBatchAccess(env, profile, batchId);
  if (!validAttendanceDate(date)) throw new HttpError(400, "Invalid attendance date");
  return restGet(
    env,
    `/rest/v1/attendance_audit_log?institute_id=eq.${profile.institute_id}&batch_id=eq.${batchId}&attendance_date=eq.${date}&select=student_id,subject,action,old_status,new_status,old_state,new_state,changed_by,changed_at&order=changed_at.desc&limit=200`,
    "attendance audit log"
  );
}

/* ---------------- MAIN REQUEST HANDLER ---------------- */

function corsHeaders(request, env) {
  const allowed = val(env, "ALLOWED_ORIGIN")
    .split(",")
    .map(x => x.trim())
    .filter(Boolean);

  const origin = request.headers.get("Origin") || "";

  return {
    "Access-Control-Allow-Origin":
      allowed.includes(origin) ? origin : allowed[0] || "*",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function jsonResponse(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...headers,
      "Content-Type": "application/json"
    }
  });
}

function getBearerToken(request) {
  const header = request.headers.get("Authorization") || "";
  return header.startsWith("Bearer ") ? header.slice(7) : "";
}

function readRoute(path, pattern) {
  const match = path.match(pattern);
  return match ? decodeURIComponent(match[1]) : null;
}

async function handleRequest(request, env) {
  const headers = corsHeaders(request, env);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }

  try {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method;

    if (path === "/api/health" && method === "GET") {
      const missing = [
        "SUPABASE_URL",
        "SUPABASE_ANON_KEY",
        "SUPABASE_SERVICE_ROLE_KEY"
      ].filter(key => !val(env, key));

      return jsonResponse({
        ok: missing.length === 0,
        data: { missing }
      }, missing.length ? 500 : 200, headers);
    }

    const auth = await authenticate(env, getBearerToken(request));

    let body = {};

    if (["POST", "PATCH", "PUT"].includes(method)) {
      try {
        body = await request.json();
      } catch {
        throw new HttpError(400, "Invalid JSON body");
      }
    }

    /* PROFILE SELECTION */

    if (path === "/api/select-profile" && method === "POST") {
      const profile = await selectProfile(env, auth, body);

      return jsonResponse({
        ok: true,
        data: profile
      }, 200, headers);
    }

    /* ADMIN USER MANAGEMENT */

    if (path === "/api/users" && method === "POST") {
      const admin = await requireAdmin(env, auth);
      const result = await createProfile(env, admin, body);

      return jsonResponse({
        ok: true,
        data: result
      }, 201, headers);
    }

    const deleteUserId = readRoute(path, /^\/api\/users\/([^/]+)$/);

    if (deleteUserId && method === "DELETE") {
      const admin = await requireAdmin(env, auth);
      const result = await deleteUserProfile(env, admin, deleteUserId);

      return jsonResponse({
        ok: true,
        data: result
      }, 200, headers);
    }

    /* ALL REMAINING MANAGEMENT ROUTES REQUIRE ADMIN */

    const activeProfile = await getActiveProfile(env, auth);
    const role = activeProfile.role;
    const isAdmin = role === "admin";
    const canManage = isAdmin || role === "teacher";
    const ok = (data, status = 200) => jsonResponse({ ok: true, data }, status, headers);

    if (!activeProfile.institute_id) {
      throw new HttpError(403, "This profile is not attached to an institute");
    }
    
/* AI CHAT ROUTE */

if (path === "/api/ai/chat" && method === "POST") {
  const answer = await askGemini(env, body.message, activeProfile);

  return ok({ answer });
}
    /* READS ALLOWED FOR EVERY ROLE (scoped to what that profile may see) */

    if (method === "GET") { 
      if (path === "/api/attendance") {
  if (!canManage) {
    throw new HttpError(403, "Only admins and teachers can view attendance");
  }

  return ok(await getAttendance(
    env,
    activeProfile,
    url.searchParams.get("batch_id"),
    url.searchParams.get("date"),
    url.searchParams.get("subject")
  ));
      }
      if (path === "/api/attendance/report" || path === "/api/attendance/pending" || path === "/api/attendance/audit") {
        if (!canManage) throw new HttpError(403, "Only admins and teachers can view attendance reports");
        if (path === "/api/attendance/report") return ok(await attendanceReport(env, activeProfile, url.searchParams));
        if (path === "/api/attendance/pending") return ok(await pendingAttendance(env, activeProfile, url.searchParams.get("date")));
        if (!isAdmin) throw new HttpError(403, "Only admins can view the attendance audit log");
        return ok(await attendanceAudit(env, activeProfile, url.searchParams));
      }
      if (path === "/api/events") return ok(await listModule(env, activeProfile, "events"));
      if (path === "/api/batches") return ok(await listBatches(env, activeProfile));
      if (path === "/api/students") return ok(await listStudents(env, activeProfile));
      if (path === "/api/exams") return ok(await listExams(env, activeProfile));
      if (path === "/api/results") {
        return ok(await listResults(env, activeProfile, url.searchParams.get("exam_id")));
      }
      if (path === "/api/payments") {
        return ok(await listScoped(env, activeProfile, "fee_payments", "payment_date.desc"));
      }
      if (path === "/api/fees" && !isAdmin) {
        return ok(await listScoped(env, activeProfile, "fees", "created_at.desc"));
      }
    }

    /* EXAMS AND RESULTS: ADMIN OR ASSIGNED TEACHER */

    if (path === "/api/results" && method === "POST") {
      if (!canManage) throw new HttpError(403, "Only admins and teachers can enter results");
      return ok(await saveResult(env, activeProfile, body), 201);
    }

    const examMatch = path.match(/^\/api\/exams(?:\/([^/]+))?$/);

    if (examMatch && method !== "GET") {
      if (!canManage) throw new HttpError(403, "Only admins and teachers can manage exams");
      const examId = examMatch[1] ? decodeURIComponent(examMatch[1]) : null;

      if (!examId && method === "POST") return ok(await createExam(env, activeProfile, body), 201);
      if (examId && method === "PATCH") return ok(await updateExam(env, activeProfile, examId, body));
      if (examId && method === "DELETE") {
        const adminOnly = await requireAdmin(env, auth);
        return ok(await deleteExam(env, adminOnly, examId));
      }
    }
/* ATTENDANCE SAVE: ADMIN OR ASSIGNED TEACHER */

if (path === "/api/attendance" && method === "POST") {
  if (!canManage) {
    throw new HttpError(403, "Only admins and teachers can mark attendance");
  }

  return ok(await saveAttendance(env, activeProfile, body), 201);
}
    /* ADMIN-ONLY MANAGEMENT */

    const admin = await requireAdmin(env, auth);
    if (path === "/api/teachers" && method === "GET") {
      return ok(await listTeachers(env, admin));
}
    if (path === "/api/teacher-assignments" && method === "POST") {
  return ok(await assignTeacherBatch(env, admin, body), 201);
}

if (path === "/api/teacher-assignments" && method === "DELETE") {
  return ok(await removeTeacherBatch(env, admin, url.searchParams));
}
    if (path === "/api/batches" && method === "POST") {
      return ok(await createBatch(env, admin, body), 201);
    }

    if (path === "/api/parents" && method === "GET") {
      return ok(await listParents(env, admin));
    }

    if (path === "/api/parent-links" && method === "POST") {
      return ok(await linkParent(env, admin, body), 201);
    }

    if (path === "/api/parent-links" && method === "DELETE") {
      return ok(await unlinkParent(env, admin, url.searchParams));
    }

    /* FEE PAYMENTS */

    const paymentFeeId = readRoute(path, /^\/api\/fees\/([^/]+)\/payments$/);

    if (paymentFeeId && method === "GET") {
      return ok(await listPayments(env, admin, paymentFeeId));
    }

    if (paymentFeeId && method === "POST") {
      return ok(await addPayment(env, admin, paymentFeeId, body), 201);
    }

    if (path === "/api/payments" && method === "POST") {
      return ok(await addPayment(env, admin, String(body.fee_id || ""), body), 201);
    }

    /* FEES, EXPENSES, EVENTS */

    const match = path.match(/^\/api\/(fees|expenses|events)(?:\/([^/]+))?$/);

    if (match) {
      const module = match[1];
      const id = match[2] ? decodeURIComponent(match[2]) : null;

      if (!id && method === "GET") return ok(await listModule(env, admin, module));
      if (!id && method === "POST") return ok(await createModule(env, admin, module, body), 201);
      if (id && method === "PATCH") return ok(await updateModule(env, admin, module, id, body));
      if (id && method === "DELETE") return ok(await deleteModule(env, admin, module, id));
    }

    throw new HttpError(404, "API route not found");

  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;

    return jsonResponse({
      ok: false,
      error: error.message || "Internal server error"
    }, status, headers);
  }
}

export default {
  async fetch(request, env) {
    return handleRequest(request, env);
  }
};
export { saveAttendance, getAttendance, attendanceReport, pendingAttendance };
