const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { connectDB } = require('./database');
const { Mentor, Student } = require('./models');
let geminiModule = null;
try { geminiModule = require('./gemini'); } catch(e) { console.warn('Gemini module not loaded:', e.message); }
const initGemini = geminiModule?.initGemini || (() => false);
const quickAnalysis = geminiModule?.quickAnalysis || (async () => null);
const fullReport = geminiModule?.fullReport || (async () => null);

let openaiModule = null;
try { openaiModule = require('./openai-ai'); } catch(e) { console.warn('OpenAI module not loaded:', e.message); }
const initOpenAI = openaiModule?.initOpenAI || (() => false);
const openaiAnalysis = openaiModule?.openaiAnalysis || (async () => null);

let anthropicModule = null;
try { anthropicModule = require('./anthropic-ai'); } catch(e) { console.warn('Anthropic module not loaded:', e.message); }
const initAnthropic = anthropicModule?.initAnthropic || (() => false);
const anthropicAnalysis = anthropicModule?.anthropicAnalysis || (async () => null);

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'video-portal-secret-key-change-in-production';
const GCS_BUCKET = process.env.GCS_BUCKET || '';
const VIDEOS_DIR = path.join(__dirname, '..', 'videos');

if (!fs.existsSync(VIDEOS_DIR)) fs.mkdirSync(VIDEOS_DIR, { recursive: true });

// GCS
let bucket = null;
if (GCS_BUCKET) {
  const { Storage } = require('@google-cloud/storage');
  bucket = new Storage().bucket(GCS_BUCKET);
}

async function uploadToGCS(filePath, destName) {
  if (!bucket) return null;
  await bucket.upload(filePath, { destination: `videos/${destName}`, metadata: { contentType: 'video/webm' } });
  fs.unlinkSync(filePath);
  return `https://storage.googleapis.com/${GCS_BUCKET}/videos/${destName}`;
}

async function deleteFromGCS(videoPath) {
  if (!bucket || !videoPath) return;
  try { const f = videoPath.includes('/') ? videoPath.split('/').pop() : videoPath; await bucket.file(`videos/${f}`).delete(); } catch (e) { console.error('GCS delete:', e.message); }
}

// Multer
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, VIDEOS_DIR),
    filename: (req, file, cb) => cb(null, `${req.params.rollNo}_${Date.now()}.webm`)
  }),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, true)
});

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));
if (!GCS_BUCKET) app.use('/videos', express.static(VIDEOS_DIR));

function auth(req, res, next) {
  const token = req.headers['authorization']?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Access token required' });
  try { req.mentor = jwt.verify(token, JWT_SECRET); next(); }
  catch { return res.status(403).json({ error: 'Invalid or expired token' }); }
}

// ==================== NODEMAILER ====================
const nodemailer = require('nodemailer');
const SMTP_USER = process.env.SMTP_USER || '';
const SMTP_PASS = process.env.SMTP_PASS || '';
let transporter = null;
if (SMTP_USER && SMTP_PASS) {
  transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: SMTP_USER, pass: SMTP_PASS }
  });
  console.log('Email transporter ready');
}

function generateOTP() { return Math.floor(100000 + Math.random() * 900000).toString(); }

// ==================== AUTH (OTP) ====================
// Send OTP to mentor's email
app.post('/api/auth/send-otp', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'Email is required' });
    
    const mentor = await Mentor.findOne({ email: email.toLowerCase().trim() });
    if (!mentor) return res.status(404).json({ error: 'Email not registered. Contact admin.' });
    if (!transporter) return res.status(500).json({ error: 'Email service not configured' });

    const otp = generateOTP();
    mentor.otp_code = otp;
    mentor.otp_expires = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes
    await mentor.save();

    await transporter.sendMail({
      from: `"SelfIntro Portal" <${SMTP_USER}>`,
      to: mentor.email,
      subject: `Your Login OTP: ${otp}`,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:400px;margin:0 auto;padding:20px;background:#f9f9f9;border-radius:10px">
          <h2 style="color:#f97316;margin:0 0 10px">SelfIntro Portal</h2>
          <p style="color:#333;margin:0 0 15px">Hi <strong>${mentor.name}</strong>, your one-time login code is:</p>
          <div style="background:#fff;border:2px solid #f97316;border-radius:8px;padding:15px;text-align:center;font-size:32px;font-weight:bold;letter-spacing:8px;color:#f97316">${otp}</div>
          <p style="color:#888;font-size:12px;margin:15px 0 0">This code expires in 5 minutes. Do not share it with anyone.</p>
        </div>
      `
    });

    console.log(`OTP sent to ${mentor.email} for ${mentor.login_id}`);
    res.json({ success: true, message: 'OTP sent to your email', name: mentor.name });
  } catch (err) { console.error('Send OTP error:', err); res.status(500).json({ error: 'Failed to send OTP. Try again.' }); }
});

// Verify OTP and login
app.post('/api/auth/verify-otp', async (req, res) => {
  try {
    const { email, otp } = req.body;
    if (!email || !otp) return res.status(400).json({ error: 'Email and OTP are required' });

    const mentor = await Mentor.findOne({ email: email.toLowerCase().trim() });
    if (!mentor) return res.status(404).json({ error: 'Email not found' });
    if (!mentor.otp_code || !mentor.otp_expires) return res.status(400).json({ error: 'No OTP requested. Send OTP first.' });
    if (new Date() > mentor.otp_expires) { mentor.otp_code = null; mentor.otp_expires = null; await mentor.save(); return res.status(410).json({ error: 'OTP expired. Request a new one.' }); }
    if (mentor.otp_code !== otp.trim()) return res.status(401).json({ error: 'Invalid OTP' });

    // Clear OTP after successful verification
    mentor.otp_code = null;
    mentor.otp_expires = null;
    mentor.is_registered = true; // Mark as active
    await mentor.save();

    const token = jwt.sign(
      { id: mentor._id.toString(), login_id: mentor.login_id, name: mentor.name, technology: mentor.technology, pool: mentor.pool, is_admin: mentor.is_admin || false },
      JWT_SECRET, { expiresIn: '24h' }
    );
    res.json({ token, mentor: { id: mentor._id, name: mentor.name, login_id: mentor.login_id, technology: mentor.technology, pool: mentor.pool, is_admin: mentor.is_admin || false } });
  } catch (err) { console.error('Verify OTP error:', err); res.status(500).json({ error: 'Server error' }); }
});

app.get('/api/auth/mentors', async (req, res) => {
  try { res.json(await Mentor.find({ email: { $ne: null } }, 'login_id name technology pool email').lean().sort('name')); }
  catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// ==================== STUDENTS ====================
app.get('/api/students', auth, async (req, res) => {
  try {
    const mentorExists = await Mentor.findById(req.mentor.id).lean();
    if (!mentorExists) return res.status(401).json({ error: 'Session expired.' });
    const students = await Student.find({ support_mentor_id: req.mentor.id })
      .select('roll_no name gender technology pool video_submitted video_url submitted_at video_path video_duration ai_score ai_level ai_readiness ai_brief ai_analyzed ai_communication ai_confidence ai_eye_contact ai_content ai_report_generated mentor_score mentor_level mentor_analyzed mentor_positives mentor_improvements mentor_suggestions')
      .lean().sort('roll_no');
    res.json({ students, total: students.length, submitted: students.filter(s => s.video_submitted).length });
  } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// ==================== VIDEO UPLOAD + AUTO AI ANALYSIS ====================
app.post('/api/videos/:rollNo', auth, (req, res) => {
  upload.single('video')(req, res, async function(uploadErr) {
    try {
      if (uploadErr) return res.status(400).json({ error: 'Upload failed: ' + uploadErr.message });
      const { rollNo } = req.params;
      const duration = parseFloat(req.body.duration) || 0;

      const student = await Student.findOne({ roll_no: rollNo, support_mentor_id: req.mentor.id });
      if (!student) { if (req.file) fs.unlinkSync(req.file.path); return res.status(404).json({ error: 'Student not found' }); }
      if (student.video_submitted) { if (req.file) fs.unlinkSync(req.file.path); return res.status(409).json({ error: 'Already submitted' }); }
      if (!req.file) return res.status(400).json({ error: 'No video file' });

      // Upload to GCS first if available, then save to DB and respond
      let videoUrl = `/videos/${req.file.filename}`;
      if (bucket) {
        try {
          console.log(`Uploading ${rollNo} to GCS...`);
          const gcsUrl = await uploadToGCS(req.file.path, req.file.filename);
          if (gcsUrl) { videoUrl = gcsUrl; console.log(`GCS done for ${rollNo}`); }
        } catch (gcsErr) { console.error(`GCS failed for ${rollNo}:`, gcsErr.message); }
      }

      student.video_submitted = true;
      student.video_path = req.file.filename;
      student.video_url = videoUrl;
      student.video_duration = duration;
      student.submitted_at = new Date();
      await student.save();

      res.json({ success: true, message: 'Video submitted', video_url: videoUrl, duration });

    } catch (err) { console.error('Upload error:', err); res.status(500).json({ error: 'Server error' }); }
  });
});

// ==================== VIDEO DELETE ====================
app.delete('/api/videos/:rollNo', auth, async (req, res) => {
  try {
    const student = await Student.findOne({ roll_no: req.params.rollNo, support_mentor_id: req.mentor.id });
    if (!student) return res.status(404).json({ error: 'Student not found' });
    if (!student.video_submitted) return res.status(400).json({ error: 'No video to delete' });

    if (bucket) await deleteFromGCS(student.video_path);
    else { const p = path.join(VIDEOS_DIR, student.video_path); if (fs.existsSync(p)) fs.unlinkSync(p); }

    student.video_submitted = false; student.video_path = null; student.video_url = null;
    student.video_duration = null; student.submitted_at = null;
    student.ai_score = null; student.ai_level = null; student.ai_readiness = null;
    student.ai_communication = null; student.ai_confidence = null; student.ai_eye_contact = null;
    student.ai_content = null; student.ai_brief = null; student.ai_analyzed = false;
    student.ai_full_report = null; student.ai_report_generated = false;
    await student.save();
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// ==================== GENERATE FULL AI REPORT ====================
app.post('/api/ai/report/:rollNo', auth, async (req, res) => {
  try {
    const student = await Student.findOne({ roll_no: req.params.rollNo, support_mentor_id: req.mentor.id });
    if (!student) return res.status(404).json({ error: 'Student not found' });
    if (!student.video_submitted) return res.status(400).json({ error: 'No video submitted' });

    // Return cached report if already generated, but ensure scores are synced
    if (student.ai_report_generated && student.ai_full_report) {
      // Sync quick scores with full report scores if they differ
      const r = student.ai_full_report;
      if (student.ai_score !== r.overall_score || student.ai_level !== r.level) {
        student.ai_score = r.overall_score;
        student.ai_level = r.level;
        student.ai_readiness = r.interview_readiness;
        student.ai_communication = r.communication?.score || student.ai_communication;
        student.ai_confidence = r.confidence?.score || student.ai_confidence;
        student.ai_eye_contact = r.eye_contact?.score || student.ai_eye_contact;
        student.ai_content = r.content?.score || student.ai_content;
        await student.save();
      }
      return res.json({ report: student.ai_full_report, cached: true });
    }

    console.log(`Generating full report for ${req.params.rollNo}...`);
    const report = await fullReport(student.video_url, {
      name: student.name, roll_no: student.roll_no,
      technology: student.technology, college: student.college
    });

    if (!report) return res.status(500).json({ error: 'AI analysis failed. Try again.' });

    student.ai_full_report = report;
    student.ai_report_generated = true;
    // Always sync quick scores with full report for consistency
    student.ai_score = report.overall_score;
    student.ai_level = report.level;
    student.ai_readiness = report.interview_readiness;
    student.ai_communication = report.communication?.score || student.ai_communication;
    student.ai_confidence = report.confidence?.score || student.ai_confidence;
    student.ai_eye_contact = report.eye_contact?.score || student.ai_eye_contact;
    student.ai_content = report.content?.score || student.ai_content;
    student.ai_analyzed = true;
    await student.save();

    console.log(`Full report generated for ${req.params.rollNo}`);
    res.json({ report, cached: false });
  } catch (err) { console.error('Report error:', err); res.status(500).json({ error: 'Server error' }); }
});

// GET full report (for viewing/downloading)
app.get('/api/ai/report/:rollNo', auth, async (req, res) => {
  try {
    const student = await Student.findOne({ roll_no: req.params.rollNo, support_mentor_id: req.mentor.id }).lean();
    if (!student) return res.status(404).json({ error: 'Student not found' });
    if (!student.ai_report_generated) return res.status(404).json({ error: 'Report not generated yet' });
    res.json({
      report: student.ai_full_report,
      student: { roll_no: student.roll_no, name: student.name, technology: student.technology, college: student.college, pool: student.pool, gender: student.gender },
      video_url: student.video_url,
      video_duration: student.video_duration
    });
  } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// ==================== DATA ANALYTICS ====================
app.get('/api/analytics/dashboard', auth, async (req, res) => {
  try {
    // Get mentor's technology to filter
    const mentorDoc = await Mentor.findById(req.mentor.id).lean();
    const myTech = mentorDoc?.technology || req.mentor.technology;

    const [allStudents, allMentors] = await Promise.all([
      Student.find({ technology: myTech }).populate('support_mentor_id', 'name login_id technology pool').lean(),
      Mentor.find({ technology: myTech }).lean()
    ]);

    const total = allStudents.length;
    const submitted = allStudents.filter(s => s.video_submitted).length;
    const analyzed = allStudents.filter(s => s.ai_analyzed).length;

    // By mentor (same technology only)
    const mentorMap = {};
    allStudents.forEach(s => {
      const mid = s.support_mentor_id?._id?.toString() || 'unknown';
      if (!mentorMap[mid]) mentorMap[mid] = { name: s.support_mentor_id?.name || 'Unknown', login_id: s.support_mentor_id?.login_id || '', technology: s.support_mentor_id?.technology || '', pool: s.support_mentor_id?.pool || '', total: 0, submitted: 0, analyzed: 0, scores: [] };
      mentorMap[mid].total++;
      if (s.video_submitted) mentorMap[mid].submitted++;
      if (s.ai_analyzed) { mentorMap[mid].analyzed++; mentorMap[mid].scores.push(s.ai_score); }
    });
    const byMentor = Object.values(mentorMap).map(m => ({
      ...m, scores: undefined,
      avg_score: m.scores.length ? (m.scores.reduce((a, b) => a + b, 0) / m.scores.length).toFixed(1) : null,
      completion: m.total ? ((m.submitted / m.total) * 100).toFixed(1) : '0'
    })).sort((a, b) => parseFloat(b.completion) - parseFloat(a.completion));

    // Level distribution
    const levels = { Expert: 0, Advanced: 0, Intermediate: 0, Beginner: 0 };
    allStudents.forEach(s => { if (s.ai_level && levels.hasOwnProperty(s.ai_level)) levels[s.ai_level]++; });

    // Top & bottom performers
    const scored = allStudents.filter(s => s.ai_analyzed && s.ai_score).sort((a, b) => b.ai_score - a.ai_score);
    const topPerformers = scored.slice(0, 10).map(s => ({ roll_no: s.roll_no, name: s.name, score: s.ai_score, level: s.ai_level, technology: s.technology }));
    const needsImprovement = scored.slice(-10).reverse().map(s => ({ roll_no: s.roll_no, name: s.name, score: s.ai_score, level: s.ai_level, technology: s.technology }));

    // Overall averages
    const allScores = allStudents.filter(s => s.ai_analyzed);
    const avgOverall = allScores.length ? (allScores.reduce((a, s) => a + (s.ai_score || 0), 0) / allScores.length).toFixed(1) : null;
    const avgComm = allScores.length ? (allScores.reduce((a, s) => a + (s.ai_communication || 0), 0) / allScores.length).toFixed(1) : null;
    const avgConf = allScores.length ? (allScores.reduce((a, s) => a + (s.ai_confidence || 0), 0) / allScores.length).toFixed(1) : null;
    const avgEye = allScores.length ? (allScores.reduce((a, s) => a + (s.ai_eye_contact || 0), 0) / allScores.length).toFixed(1) : null;
    const avgContent = allScores.length ? (allScores.reduce((a, s) => a + (s.ai_content || 0), 0) / allScores.length).toFixed(1) : null;

    res.json({
      technology: myTech,
      overview: { total, submitted, pending: total - submitted, analyzed, completion: total ? ((submitted / total) * 100).toFixed(1) : '0' },
      averages: { overall: avgOverall, communication: avgComm, confidence: avgConf, eye_contact: avgEye, content: avgContent },
      levels, byMentor, topPerformers, needsImprovement,
      totalMentors: allMentors.length
    });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

// Re-sync scores: for videos WITH full report, sync dashboard to report scores
// For videos with ONLY quick scores (no full report), clear scores so they re-analyze
app.post('/api/analytics/resync', auth, async (req, res) => {
  try {
    let fixedFromReport = 0, clearedQuickOnly = 0;
    
    // 1. Sync from full reports
    const withReport = await Student.find({ ai_report_generated: true, ai_full_report: { $ne: null } });
    for (const s of withReport) {
      const r = s.ai_full_report;
      if (r && (s.ai_score !== r.overall_score || s.ai_level !== r.level)) {
        s.ai_score = r.overall_score; s.ai_level = r.level;
        s.ai_readiness = r.interview_readiness;
        s.ai_communication = r.communication?.score; s.ai_confidence = r.confidence?.score;
        s.ai_eye_contact = r.eye_contact?.score; s.ai_content = r.content?.score;
        await s.save(); fixedFromReport++;
      }
    }
    
    // 2. Clear old quick-only scores (no full report) so background re-analyzes them
    const quickOnly = await Student.find({ ai_analyzed: true, ai_report_generated: { $ne: true }, video_submitted: true });
    for (const s of quickOnly) {
      s.ai_score = null; s.ai_level = null; s.ai_readiness = null;
      s.ai_communication = null; s.ai_confidence = null; s.ai_eye_contact = null;
      s.ai_content = null; s.ai_brief = null; s.ai_analyzed = false;
      await s.save(); clearedQuickOnly++;
    }
    
    res.json({ success: true, synced_from_reports: fixedFromReport, cleared_quick_only: clearedQuickOnly });
  } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// ==================== ANALYSIS API (existing) ====================
app.get('/api/analysis/videos', async (req, res) => {
  try {
    const { technology, mentor, status } = req.query;
    const filter = {};
    if (technology) filter.technology = technology;
    if (status === 'submitted') filter.video_submitted = true;
    else if (status === 'pending') filter.video_submitted = false;
    if (mentor) { const m = await Mentor.findOne({ login_id: mentor }); if (m) filter.support_mentor_id = m._id; }
    const videos = await Student.find(filter).populate('support_mentor_id', 'name login_id').lean().sort('technology roll_no');
    res.json({ total: videos.length, submitted: videos.filter(v => v.video_submitted).length, pending: videos.filter(v => !v.video_submitted).length, videos });
  } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

app.get('/api/analysis/stats', async (req, res) => {
  try {
    const [total, submitted, byTech] = await Promise.all([
      Student.countDocuments(), Student.countDocuments({ video_submitted: true }),
      Student.aggregate([{ $group: { _id: '$technology', total: { $sum: 1 }, submitted: { $sum: { $cond: ['$video_submitted', 1, 0] } } } }])
    ]);
    res.json({ total_students: total, total_submitted: submitted, total_pending: total - submitted, by_technology: byTech });
  } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

app.get('/api/analysis/export', async (req, res) => {
  try {
    const data = await Student.find({ video_submitted: true }).populate('support_mentor_id', 'name login_id').lean().sort('technology roll_no');
    res.json({ export_date: new Date().toISOString(), total_videos: data.length, data });
  } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

app.get('/api/analysis/download/:rollNo', async (req, res) => {
  try {
    const student = await Student.findOne({ roll_no: req.params.rollNo }).lean();
    if (!student?.video_path) return res.status(404).json({ error: 'Video not found' });
    if (student.video_url?.startsWith('http')) {
      // Download from GCS and pipe to client with download headers
      const client = student.video_url.startsWith('https') ? require('https') : require('http');
      res.setHeader('Content-Disposition', `attachment; filename="${student.roll_no}_self_intro.webm"`);
      res.setHeader('Content-Type', 'video/webm');
      client.get(student.video_url, (gcsRes) => { gcsRes.pipe(res); }).on('error', () => res.status(500).json({ error: 'Download failed' }));
      return;
    }
    const fp = path.join(VIDEOS_DIR, student.video_path);
    if (!fs.existsSync(fp)) return res.status(404).json({ error: 'File missing' });
    res.download(fp, `${student.roll_no}_self_intro.webm`);
  } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// ==================== MENTOR MANUAL ANALYSIS ====================
const POSITIVE_OPTIONS = ['Good eye contact','Clear speech and pronunciation','Confident body language','Well-structured introduction','Good vocabulary usage','Natural smile and expressions','Proper greeting and closing','Mentioned relevant skills/projects','Good voice modulation','Maintained steady pace','Professional appearance','Enthusiastic and energetic','Good time management'];
const IMPROVE_OPTIONS = ['Needs more eye contact','Reduce filler words (um, uh, like)','Improve body language','Needs better structure','Improve vocabulary','Speak more clearly','Needs stronger closing','Should mention projects/achievements','Reduce nervousness','Improve voice modulation','Better time management','Needs more confidence','Should smile more'];

app.get('/api/mentor/options', auth, (req, res) => {
  res.json({ positives: POSITIVE_OPTIONS, improvements: IMPROVE_OPTIONS });
});

app.post('/api/mentor/analyze/:rollNo', auth, async (req, res) => {
  try {
    const { score, level, suggestions, positives, improvements } = req.body;
    if (!score || !level) return res.status(400).json({ error: 'Score and level are required' });
    const student = await Student.findOne({ roll_no: req.params.rollNo, support_mentor_id: req.mentor.id });
    if (!student) return res.status(404).json({ error: 'Student not found' });
    if (!student.video_submitted) return res.status(400).json({ error: 'No video submitted' });
    student.mentor_score = parseFloat(score);
    student.mentor_level = level;
    student.mentor_suggestions = suggestions || '';
    student.mentor_positives = positives || [];
    student.mentor_improvements = improvements || [];
    student.mentor_analyzed = true;
    student.mentor_analyzed_at = new Date();
    student.mentor_analyzed_by = req.mentor.name;
    await student.save();
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

app.get('/api/mentor/analyze/:rollNo', auth, async (req, res) => {
  try {
    const student = await Student.findOne({ roll_no: req.params.rollNo, support_mentor_id: req.mentor.id }).lean();
    if (!student) return res.status(404).json({ error: 'Student not found' });
    res.json({ mentor_score: student.mentor_score, mentor_level: student.mentor_level, mentor_suggestions: student.mentor_suggestions, mentor_positives: student.mentor_positives, mentor_improvements: student.mentor_improvements, mentor_analyzed: student.mentor_analyzed });
  } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// ==================== ADMIN AI ANALYSIS (OpenAI & Anthropic) ====================
app.post('/api/admin/ai/:provider/:rollNo', adminAuth, async (req, res) => {
  try {
    const { provider, rollNo } = req.params;
    const student = await Student.findOne({ roll_no: rollNo });
    if (!student) return res.status(404).json({ error: 'Student not found' });
    if (!student.video_submitted) return res.status(400).json({ error: 'No video submitted' });
    const info = { name: student.name, roll_no: student.roll_no, technology: student.technology, college: student.college };

    if (provider === 'gemini') {
      const report = await fullReport(student.video_url, info);
      if (!report) return res.status(500).json({ error: 'Gemini analysis failed' });
      student.ai_full_report = report; student.ai_report_generated = true;
      student.ai_score = report.overall_score; student.ai_level = report.level;
      student.ai_readiness = report.interview_readiness; student.ai_analyzed = true;
      student.ai_communication = report.communication?.score; student.ai_confidence = report.confidence?.score;
      student.ai_eye_contact = report.eye_contact?.score; student.ai_content = report.content?.score;
      await student.save();
      return res.json({ report, cached: false });
    }
    if (provider === 'openai') {
      const report = await openaiAnalysis(student.video_url, info);
      if (!report) return res.status(500).json({ error: 'OpenAI analysis failed' });
      student.openai_report = report; student.openai_generated = true;
      await student.save();
      return res.json({ report, cached: false });
    }
    if (provider === 'anthropic') {
      const report = await anthropicAnalysis(student.video_url, info);
      if (!report) return res.status(500).json({ error: 'Anthropic analysis failed' });
      student.anthropic_report = report; student.anthropic_generated = true;
      await student.save();
      return res.json({ report, cached: false });
    }
    res.status(400).json({ error: 'Invalid provider' });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

// Admin: Run ALL AI engines at once for a student
app.post('/api/admin/ai-all/:rollNo', adminAuth, async (req, res) => {
  try {
    const { rollNo } = req.params;
    const student = await Student.findOne({ roll_no: rollNo });
    if (!student) return res.status(404).json({ error: 'Student not found' });
    if (!student.video_submitted) return res.status(400).json({ error: 'No video submitted' });
    const info = { name: student.name, roll_no: student.roll_no, technology: student.technology, college: student.college };

    const results = { gemini: null, openai: null, anthropic: null };
    const errors = {};

    // Run all 3 in parallel
    const [geminiResult, openaiResult, anthropicResult] = await Promise.allSettled([
      fullReport(student.video_url, info),
      openaiAnalysis(student.video_url, info),
      anthropicAnalysis(student.video_url, info)
    ]);

    // Process Gemini
    if (geminiResult.status === 'fulfilled' && geminiResult.value) {
      const report = geminiResult.value;
      student.ai_full_report = report; student.ai_report_generated = true;
      student.ai_score = report.overall_score; student.ai_level = report.level;
      student.ai_readiness = report.interview_readiness; student.ai_analyzed = true;
      student.ai_communication = report.communication?.score; student.ai_confidence = report.confidence?.score;
      student.ai_eye_contact = report.eye_contact?.score; student.ai_content = report.content?.score;
      results.gemini = { score: report.overall_score, level: report.level };
    } else { errors.gemini = geminiResult.reason?.message || 'Failed'; }

    // Process OpenAI
    if (openaiResult.status === 'fulfilled' && openaiResult.value) {
      const report = openaiResult.value;
      student.openai_report = report; student.openai_generated = true;
      results.openai = { score: report.overall_score, level: report.level };
    } else { errors.openai = openaiResult.reason?.message || 'Failed'; }

    // Process Anthropic
    if (anthropicResult.status === 'fulfilled' && anthropicResult.value) {
      const report = anthropicResult.value;
      student.anthropic_report = report; student.anthropic_generated = true;
      results.anthropic = { score: report.overall_score, level: report.level };
    } else { errors.anthropic = anthropicResult.reason?.message || 'Failed'; }

    await student.save();
    console.log(`All AI done for ${rollNo}:`, results);
    res.json({ success: true, results, errors: Object.keys(errors).length ? errors : undefined });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

// Admin: Bulk Run ALL AI engines for multiple students
app.post('/api/admin/ai-all-bulk', adminAuth, async (req, res) => {
  try {
    const { roll_numbers } = req.body;
    if (!roll_numbers || !roll_numbers.length) return res.status(400).json({ error: 'No roll numbers provided' });
    
    // Start processing in background, respond immediately
    res.json({ success: true, message: `Started AI analysis for ${roll_numbers.length} students`, count: roll_numbers.length });

    // Process sequentially to avoid rate limits
    for (const rollNo of roll_numbers) {
      try {
        const student = await Student.findOne({ roll_no: rollNo });
        if (!student || !student.video_submitted) continue;
        const info = { name: student.name, roll_no: student.roll_no, technology: student.technology, college: student.college };

        const [geminiResult, openaiResult, anthropicResult] = await Promise.allSettled([
          fullReport(student.video_url, info),
          openaiAnalysis(student.video_url, info),
          anthropicAnalysis(student.video_url, info)
        ]);

        if (geminiResult.status === 'fulfilled' && geminiResult.value) {
          const r = geminiResult.value;
          student.ai_full_report = r; student.ai_report_generated = true;
          student.ai_score = r.overall_score; student.ai_level = r.level;
          student.ai_readiness = r.interview_readiness; student.ai_analyzed = true;
          student.ai_communication = r.communication?.score; student.ai_confidence = r.confidence?.score;
          student.ai_eye_contact = r.eye_contact?.score; student.ai_content = r.content?.score;
        }
        if (openaiResult.status === 'fulfilled' && openaiResult.value) {
          student.openai_report = openaiResult.value; student.openai_generated = true;
        }
        if (anthropicResult.status === 'fulfilled' && anthropicResult.value) {
          student.anthropic_report = anthropicResult.value; student.anthropic_generated = true;
        }
        await student.save();
        console.log(`Bulk AI done for ${rollNo}`);
      } catch (e) { console.error(`Bulk AI error for ${rollNo}:`, e.message); }
    }
    console.log('Bulk AI processing complete');
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

// Admin: Get all submitted students for global AI run
app.get('/api/admin/submitted-students', adminAuth, async (req, res) => {
  try {
    const students = await Student.find({ video_submitted: true }).select('roll_no name technology ai_report_generated openai_generated anthropic_generated').lean().sort('roll_no');
    res.json({ students, total: students.length });
  } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// Admin: Get all analyses for a student
app.get('/api/admin/all-reports/:rollNo', adminAuth, async (req, res) => {
  try {
    const student = await Student.findOne({ roll_no: req.params.rollNo }).populate('support_mentor_id', 'name').lean();
    if (!student) return res.status(404).json({ error: 'Student not found' });
    res.json({
      student: { roll_no: student.roll_no, name: student.name, technology: student.technology, college: student.college, pool: student.pool },
      video_url: student.video_url,
      gemini: { generated: student.ai_report_generated, score: student.ai_score, level: student.ai_level, report: student.ai_full_report },
      openai: { generated: student.openai_generated, score: student.openai_report?.overall_score, level: student.openai_report?.level, report: student.openai_report },
      anthropic: { generated: student.anthropic_generated, score: student.anthropic_report?.overall_score, level: student.anthropic_report?.level, report: student.anthropic_report },
      mentor: { analyzed: student.mentor_analyzed, score: student.mentor_score, level: student.mentor_level, suggestions: student.mentor_suggestions, positives: student.mentor_positives, improvements: student.mentor_improvements, by: student.mentor_analyzed_by }
    });
  } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

app.use((err, req, res, next) => { console.error('Error:', err); res.status(500).json({ error: err.message }); });

// ==================== ADMIN API ====================
function adminAuth(req, res, next) {
  const token = req.headers['authorization']?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Access token required' });
  try { req.mentor = jwt.verify(token, JWT_SECRET); if (!req.mentor.is_admin) return res.status(403).json({ error: 'Admin access required' }); next(); }
  catch { return res.status(403).json({ error: 'Invalid token' }); }
}

// Admin: Full dashboard stats
app.get('/api/admin/dashboard', adminAuth, async (req, res) => {
  try {
    const [allStudents, allMentors] = await Promise.all([
      Student.find({}).populate('support_mentor_id', 'name login_id technology pool').lean(),
      Mentor.find({ is_admin: { $ne: true } }).lean()
    ]);
    const total = allStudents.length;
    const submitted = allStudents.filter(s => s.video_submitted).length;
    const analyzed = allStudents.filter(s => s.ai_report_generated).length;

    // By technology
    const techMap = {};
    allStudents.forEach(s => {
      if (!techMap[s.technology]) techMap[s.technology] = { total: 0, submitted: 0, pending: 0, analyzed: 0, scores: [], levels: { Expert: 0, Advanced: 0, Intermediate: 0, Beginner: 0 } };
      techMap[s.technology].total++;
      if (s.video_submitted) techMap[s.technology].submitted++;
      else techMap[s.technology].pending++;
      if (s.ai_report_generated && s.ai_score) { techMap[s.technology].analyzed++; techMap[s.technology].scores.push(s.ai_score); }
      if (s.ai_level && techMap[s.technology].levels.hasOwnProperty(s.ai_level)) techMap[s.technology].levels[s.ai_level]++;
    });
    const byTechnology = Object.entries(techMap).map(([tech, d]) => ({
      technology: tech, total: d.total, submitted: d.submitted, pending: d.pending, analyzed: d.analyzed, levels: d.levels,
      avg_score: d.scores.length ? (d.scores.reduce((a, b) => a + b, 0) / d.scores.length).toFixed(1) : null,
      completion: d.total ? ((d.submitted / d.total) * 100).toFixed(1) : '0'
    })).sort((a, b) => b.submitted - a.submitted);

    // By mentor
    const mentorMap = {};
    allStudents.forEach(s => {
      const mid = s.support_mentor_id?._id?.toString() || 'unknown';
      if (!mentorMap[mid]) mentorMap[mid] = { name: s.support_mentor_id?.name || 'Unknown', login_id: s.support_mentor_id?.login_id || '', technology: s.support_mentor_id?.technology || '', pool: s.support_mentor_id?.pool || '', total: 0, submitted: 0, analyzed: 0, scores: [] };
      mentorMap[mid].total++;
      if (s.video_submitted) mentorMap[mid].submitted++;
      if (s.ai_report_generated && s.ai_score) { mentorMap[mid].analyzed++; mentorMap[mid].scores.push(s.ai_score); }
    });
    const byMentor = Object.values(mentorMap).map(m => ({
      ...m, scores: undefined,
      avg_score: m.scores.length ? (m.scores.reduce((a, b) => a + b, 0) / m.scores.length).toFixed(1) : null,
      completion: m.total ? ((m.submitted / m.total) * 100).toFixed(1) : '0'
    })).sort((a, b) => parseFloat(b.completion) - parseFloat(a.completion));

    // Day-wise submissions with breakdowns
    const dayMap = {};
    allStudents.filter(s => s.submitted_at).forEach(s => {
      const day = new Date(s.submitted_at).toISOString().split('T')[0];
      if (!dayMap[day]) dayMap[day] = { count: 0, byTech: {}, byMentor: {} };
      dayMap[day].count++;
      const tech = s.technology || 'Unknown';
      const mentorName = s.support_mentor_id?.name || 'Unknown';
      dayMap[day].byTech[tech] = (dayMap[day].byTech[tech] || 0) + 1;
      dayMap[day].byMentor[mentorName] = (dayMap[day].byMentor[mentorName] || 0) + 1;
    });
    const dayWise = Object.entries(dayMap).sort().map(([date, d]) => ({ date, count: d.count, byTech: d.byTech, byMentor: d.byMentor }));

    // Level distribution
    const levels = { Expert: 0, Advanced: 0, Intermediate: 0, Beginner: 0 };
    allStudents.forEach(s => { if (s.ai_level && levels.hasOwnProperty(s.ai_level)) levels[s.ai_level]++; });

    // Top & bottom performers
    const scored = allStudents.filter(s => s.ai_report_generated && s.ai_score).sort((a, b) => b.ai_score - a.ai_score);
    const topPerformers = scored.slice(0, 10).map(s => ({ roll_no: s.roll_no, name: s.name, score: s.ai_score, level: s.ai_level, technology: s.technology, mentor: s.support_mentor_id?.name }));
    const needsImprovement = scored.slice(-10).reverse().map(s => ({ roll_no: s.roll_no, name: s.name, score: s.ai_score, level: s.ai_level, technology: s.technology, mentor: s.support_mentor_id?.name }));

    res.json({
      overview: { total, submitted, pending: total - submitted, analyzed, completion: total ? ((submitted / total) * 100).toFixed(1) : '0' },
      levels, byTechnology, byMentor, dayWise, topPerformers, needsImprovement,
      totalMentors: allMentors.length, registeredMentors: allMentors.filter(m => m.is_registered || m.email).length
    });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

// Admin: Browse all students with search
app.get('/api/admin/students', adminAuth, async (req, res) => {
  try {
    const { search, technology, mentor, status, page } = req.query;
    const filter = {};
    if (technology) filter.technology = technology;
    if (status === 'submitted') filter.video_submitted = true;
    else if (status === 'pending') filter.video_submitted = false;
    if (mentor) { const m = await Mentor.findOne({ login_id: mentor }); if (m) filter.support_mentor_id = m._id; }
    if (search) filter.$or = [{ roll_no: { $regex: search, $options: 'i' } }, { name: { $regex: search, $options: 'i' } }];
    
    const perPage = 25;
    const currentPage = parseInt(page) || 1;
    const skip = (currentPage - 1) * perPage;
    const [students, totalCount] = await Promise.all([
      Student.find(filter).populate('support_mentor_id', 'name login_id technology pool').lean().sort('technology roll_no').skip(skip).limit(perPage),
      Student.countDocuments(filter)
    ]);
    res.json({ students, count: students.length, total: totalCount, page: currentPage, totalPages: Math.ceil(totalCount / perPage), perPage });
  } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// Admin: Day-wise breakdown
app.get('/api/admin/day-breakdown/:date', adminAuth, async (req, res) => {
  try {
    const date = req.params.date;
    const start = new Date(date + 'T00:00:00.000Z');
    const end = new Date(date + 'T23:59:59.999Z');
    const students = await Student.find({ submitted_at: { $gte: start, $lte: end } }).populate('support_mentor_id', 'name login_id technology').lean();
    const byTech = {}, byMentor = {};
    students.forEach(s => {
      byTech[s.technology] = (byTech[s.technology] || 0) + 1;
      const mn = s.support_mentor_id?.name || 'Unknown';
      byMentor[mn] = (byMentor[mn] || 0) + 1;
    });
    res.json({ date, total: students.length, byTechnology: byTech, byMentor });
  } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// Admin: Day detail — breakdown by tech and mentor for a specific date
app.get('/api/admin/day-detail/:date', adminAuth, async (req, res) => {
  try {
    const date = req.params.date; // YYYY-MM-DD
    const start = new Date(date + 'T00:00:00.000Z');
    const end = new Date(date + 'T23:59:59.999Z');
    const students = await Student.find({ submitted_at: { $gte: start, $lte: end } }).populate('support_mentor_id', 'name login_id technology').lean();
    const byTech = {}, byMentor = {};
    students.forEach(s => {
      byTech[s.technology] = (byTech[s.technology] || 0) + 1;
      const mn = s.support_mentor_id?.name || 'Unknown';
      byMentor[mn] = (byMentor[mn] || 0) + 1;
    });
    res.json({ date, total: students.length, byTechnology: byTech, byMentor });
  } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// Admin: View any student's report
app.get('/api/admin/report/:rollNo', adminAuth, async (req, res) => {
  try {
    const student = await Student.findOne({ roll_no: req.params.rollNo }).populate('support_mentor_id', 'name login_id technology').lean();
    if (!student) return res.status(404).json({ error: 'Student not found' });
    res.json({
      student: { roll_no: student.roll_no, name: student.name, technology: student.technology, college: student.college, pool: student.pool, gender: student.gender, mentor: student.support_mentor_id?.name },
      video_url: student.video_url, video_duration: student.video_duration,
      ai_score: student.ai_score, ai_level: student.ai_level, ai_report_generated: student.ai_report_generated,
      report: student.ai_full_report
    });
  } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// Admin: Generate report for any student
app.post('/api/admin/report/:rollNo', adminAuth, async (req, res) => {
  try {
    const student = await Student.findOne({ roll_no: req.params.rollNo });
    if (!student) return res.status(404).json({ error: 'Student not found' });
    if (!student.video_submitted) return res.status(400).json({ error: 'No video submitted' });
    if (student.ai_report_generated && student.ai_full_report) {
      return res.json({ report: student.ai_full_report, cached: true });
    }
    const report = await fullReport(student.video_url, { name: student.name, roll_no: student.roll_no, technology: student.technology, college: student.college });
    if (!report) return res.status(500).json({ error: 'AI analysis failed' });
    student.ai_full_report = report; student.ai_report_generated = true;
    student.ai_score = report.overall_score; student.ai_level = report.level;
    student.ai_readiness = report.interview_readiness;
    student.ai_communication = report.communication?.score; student.ai_confidence = report.confidence?.score;
    student.ai_eye_contact = report.eye_contact?.score; student.ai_content = report.content?.score;
    student.ai_analyzed = true;
    await student.save();
    res.json({ report, cached: false });
  } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// Admin: Export CSV
app.get('/api/admin/export-csv', adminAuth, async (req, res) => {
  try {
    const students = await Student.find({}).populate('support_mentor_id', 'name login_id technology pool').lean().sort('technology roll_no');
    let csv = 'Roll_No,Name,Gender,College,Branch,Technology,Pool,Main_Mentor,Support_Mentor,Video_Submitted,Submitted_At,AI_Score,AI_Level,AI_Readiness,Communication,Confidence,Eye_Contact,Content\n';
    students.forEach(s => {
      csv += `"${s.roll_no}","${s.name||''}","${s.gender||''}","${s.college||''}","${s.branch||''}","${s.technology}","${s.pool||''}","${s.main_mentor||''}","${s.support_mentor_id?.name||''}",${s.video_submitted},${s.submitted_at?new Date(s.submitted_at).toISOString():''},${s.ai_score||''},${s.ai_level||''},${s.ai_readiness||''},${s.ai_communication||''},${s.ai_confidence||''},${s.ai_eye_contact||''},${s.ai_content||''}\n`;
    });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="selfintro_export_' + new Date().toISOString().split('T')[0] + '.csv"');
    res.send(csv);
  } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// ==================== SEED TEST DATA ====================
async function seedTestData() {
  try {
    // 1. Ensure J.Harshavardhini mentor exists with Pool 1 Data Specialist
    let harsha = await Mentor.findOne({ email: 'harshavardhini@technicalhub.io' });
    if (!harsha) {
      harsha = await Mentor.findOne({ login_id: 'J.Harshavardhini' });
    }
    if (!harsha) {
      harsha = await Mentor.create({
        login_id: 'J.Harshavardhini',
        name: 'J Harshavardhini',
        technology: 'Data Specialist',
        pool: 'Pool 1',
        email: 'harshavardhini@technicalhub.io',
        is_registered: false,
        is_admin: false
      });
      console.log('Created mentor: J.Harshavardhini');
    } else {
      harsha.email = 'harshavardhini@technicalhub.io';
      harsha.technology = 'Data Specialist';
      harsha.pool = 'Pool 1';
      harsha.login_id = 'J.Harshavardhini';
      harsha.name = 'J Harshavardhini';
      await harsha.save();
      console.log('Updated mentor: J.Harshavardhini');
    }

    // 2. Make sure G.Kishore also has Pool 1 Data Specialist access
    const kishore = await Mentor.findOne({ login_id: 'G.Kishore' });
    if (kishore) {
      kishore.technology = 'Data Specialist';
      kishore.pool = 'Pool 1';
      await kishore.save();
      console.log('Updated G.Kishore to Pool 1 Data Specialist');
    }

    // 3. Create 6 test students assigned to harsha
    const testStudents = [
      { roll_no: 'TEST001', name: 'Test Leader', gender: 'Male', college: 'Test College', branch: 'Test Branch', technology: 'Data Specialist', pool: 'Pool 1', main_mentor: 'G.Kishore' },
      { roll_no: 'TEST002', name: 'Test Member 2', gender: 'Female', college: 'Test College', branch: 'Test Branch', technology: 'Data Specialist', pool: 'Pool 1', main_mentor: 'G.Kishore' },
      { roll_no: 'TEST003', name: 'Test Member 3', gender: 'Male', college: 'Test College', branch: 'Test Branch', technology: 'Data Specialist', pool: 'Pool 1', main_mentor: 'G.Kishore' },
      { roll_no: 'TEST004', name: 'Test Member 4', gender: 'Female', college: 'Test College', branch: 'Test Branch', technology: 'Data Specialist', pool: 'Pool 1', main_mentor: 'G.Kishore' },
      { roll_no: 'TEST005', name: 'Test Member 5', gender: 'Male', college: 'Test College', branch: 'Test Branch', technology: 'Data Specialist', pool: 'Pool 1', main_mentor: 'G.Kishore' },
      { roll_no: 'TEST006', name: 'Test Member 6', gender: 'Female', college: 'Test College', branch: 'Test Branch', technology: 'Data Specialist', pool: 'Pool 1', main_mentor: 'G.Kishore' }
    ];

    let created = 0, skipped = 0;
    for (const ts of testStudents) {
      const exists = await Student.findOne({ roll_no: ts.roll_no });
      if (exists) { skipped++; continue; }
      await Student.create({ ...ts, support_mentor_id: harsha._id });
      created++;
    }

    return { mentor_id: harsha._id, students_created: created, students_skipped: skipped };
  } catch (err) { console.error('Seed error:', err); throw err; }
}

// API endpoint (admin can also trigger manually)
app.post('/api/admin/seed-test', adminAuth, async (req, res) => {
  try {
    const result = await seedTestData();
    res.json({ success: true, mentor_created: 'J.Harshavardhini', ...result });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

async function start() {
  await connectDB();
  
  // Auto-seed test data on startup
  try {
    const seedResult = await seedTestData();
    console.log(`Auto-seed: ${seedResult.students_created} students created, ${seedResult.students_skipped} skipped`);
  } catch (e) { console.error('Auto-seed failed:', e.message); }
  
  initGemini();
  initOpenAI();
  initAnthropic();
  app.listen(PORT, () => {
    console.log(`\n========================================`);
    console.log(`  Video Self-Intro Portal v2.2`);
    console.log(`  http://localhost:${PORT}`);
    console.log(`  Storage: ${bucket ? 'Google Cloud Storage' : 'Local'}`);
    console.log(`  AI: ${process.env.GEMINI_API_KEY ? 'Gemini 2.5 Flash' : 'Disabled'}`);
    console.log(`========================================\n`);
  });
}
start().catch(err => { console.error('Failed:', err); process.exit(1); });