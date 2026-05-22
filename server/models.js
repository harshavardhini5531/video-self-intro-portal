const mongoose = require('mongoose');

const mentorSchema = new mongoose.Schema({
  login_id: { type: String, required: true, unique: true },
  name: { type: String, required: true },
  technology: { type: String, required: true },
  pool: { type: String },
  email: { type: String, default: null },
  password_hash: { type: String, default: null },
  is_registered: { type: Boolean, default: false },
  is_admin: { type: Boolean, default: false },
  otp_code: { type: String, default: null },
  otp_expires: { type: Date, default: null },
  created_at: { type: Date, default: Date.now }
});

const studentSchema = new mongoose.Schema({
  roll_no: { type: String, required: true, unique: true },
  name: { type: String },
  gender: { type: String },
  college: { type: String },
  branch: { type: String },
  technology: { type: String, required: true },
  main_mentor: { type: String },
  support_mentor_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Mentor', required: true },
  pool: { type: String },
  video_submitted: { type: Boolean, default: false },
  video_path: { type: String, default: null },
  video_url: { type: String, default: null },
  video_duration: { type: Number, default: null },
  submitted_at: { type: Date, default: null },
  // Gemini AI
  ai_score: { type: Number, default: null },
  ai_level: { type: String, default: null },
  ai_readiness: { type: Number, default: null },
  ai_communication: { type: Number, default: null },
  ai_confidence: { type: Number, default: null },
  ai_eye_contact: { type: Number, default: null },
  ai_content: { type: Number, default: null },
  ai_brief: { type: String, default: null },
  ai_analyzed: { type: Boolean, default: false },
  ai_full_report: { type: mongoose.Schema.Types.Mixed, default: null },
  ai_report_generated: { type: Boolean, default: false },
  // OpenAI
  openai_report: { type: mongoose.Schema.Types.Mixed, default: null },
  openai_generated: { type: Boolean, default: false },
  // Anthropic
  anthropic_report: { type: mongoose.Schema.Types.Mixed, default: null },
  anthropic_generated: { type: Boolean, default: false },
  // Mentor Manual Analysis
  mentor_score: { type: Number, default: null },
  mentor_level: { type: String, default: null },
  mentor_suggestions: { type: String, default: null },
  mentor_positives: [{ type: String }],
  mentor_improvements: [{ type: String }],
  mentor_analyzed: { type: Boolean, default: false },
  mentor_analyzed_at: { type: Date, default: null },
  mentor_analyzed_by: { type: String, default: null }
});

const Mentor = mongoose.model('Mentor', mentorSchema);
const Student = mongoose.model('Student', studentSchema);

module.exports = { Mentor, Student };