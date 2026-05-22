let GoogleGenerativeAI;
try { GoogleGenerativeAI = require('@google/generative-ai').GoogleGenerativeAI; } 
catch(e) { console.warn('@google/generative-ai not installed'); }
const https = require('https');
const http = require('http');

const GEMINI_KEY = process.env.GEMINI_API_KEY || '';
let genAI = null;
let model = null;

function initGemini() {
  if (!GEMINI_KEY) { console.warn('GEMINI_API_KEY not set'); return false; }
  if (!GoogleGenerativeAI) { console.warn('Gemini SDK not installed'); return false; }
  genAI = new GoogleGenerativeAI(GEMINI_KEY);
  model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });
  console.log('Gemini AI initialized');
  return true;
}

function downloadVideo(url) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    client.get(url, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) return downloadVideo(res.headers.location).then(resolve).catch(reject);
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    }).on('error', reject);
  });
}

// Retry wrapper — retries up to 3 times with 30s delay on rate limit
async function withRetry(fn, label, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      return await fn();
    } catch (err) {
      const isRateLimit = err.message?.includes('429') || err.message?.includes('RESOURCE_EXHAUSTED') || err.message?.includes('rate');
      if (isRateLimit && i < retries - 1) {
        console.log(`${label}: Rate limited, retrying in 30s (attempt ${i + 2}/${retries})...`);
        await new Promise(r => setTimeout(r, 30000));
      } else {
        throw err;
      }
    }
  }
}

// Strict scoring rubric — shared by both quick and full analysis
const SCORING_RUBRIC = `
STRICT SCORING RUBRIC — You must follow this exactly. Do NOT inflate scores. Be honest and fair.

WHAT MAKES A GOOD SELF-INTRODUCTION (1 minute):
- Clear greeting and name statement
- Education background (college, branch, year)
- Relevant skills/technologies mentioned with specifics
- Projects or achievements (not just listing skills)
- Career goals or interests related to their technology
- Confident closing statement (not "that's it" or trailing off)

SCORING CRITERIA (1-10 scale):

9-10 (Exceptional): Only for truly outstanding performance. Professional-level English fluency, zero filler words, perfect eye contact, strong confident voice, well-structured content covering all points, engaging delivery. Very rare — less than 5% of students deserve this.

7-8 (Good): Clear speech with minor hesitations, mostly good eye contact, decent structure covering most points, some confidence visible. Student sounds prepared and practiced.

5-6 (Average): Noticeable filler words (more than 5), some grammatical errors, breaks eye contact frequently, misses some key content areas, visible nervousness but manages to complete the introduction. Most unprepared students fall here.

3-4 (Below Average): Heavy use of filler words, poor grammar, reads from notes or looks away mostly, missing major content sections, very nervous or monotone, unclear speech.

1-2 (Poor): Cannot form coherent sentences, extremely nervous to the point of stopping, no structure at all, mumbling or inaudible.

CRITICAL RULES:
- A student who just says their name, college, and "I like coding" with lots of "um" and "uh" should score 4-5, NOT 6-7.
- A student who reads from a paper or phone should have eye_contact score below 4.
- Filler words like "um", "uh", "like", "basically", "actually", "you know" — count them. More than 10 in 1 minute = fluency below 5.
- If they trail off saying "that's it" or "thank you" abruptly = closing score below 4.
- If they only mention their name and college but no skills/projects = content score below 5.
- Speaking in a mix of English and native language without intent = grammar/vocabulary below 5.
- Monotone voice with no expression = confidence below 5.

LEVEL ASSIGNMENT (must match overall_score):
- overall_score >= 8.5 → "Expert"
- overall_score >= 7.0 AND < 8.5 → "Advanced"
- overall_score >= 5.0 AND < 7.0 → "Intermediate"
- overall_score < 5.0 → "Beginner"

interview_readiness = overall_score × 10

overall_score MUST equal the average of communication_score, confidence_score, eye_contact_score, and content_score (rounded to 1 decimal).`;

// QUICK ANALYSIS
async function quickAnalysis(videoUrl) {
  if (!model) return null;
  return withRetry(async () => {
    const videoBuffer = await downloadVideo(videoUrl);
    const base64Video = videoBuffer.toString('base64');

    const prompt = `You are a strict but fair interview assessor. Analyze this self-introduction video carefully.

${SCORING_RUBRIC}

Watch the ENTIRE video carefully before scoring. Pay attention to:
- How many filler words are used
- Whether they maintain eye contact with camera
- Whether their content covers name, education, skills, projects, goals
- Voice clarity and confidence level
- Body language and facial expressions

Return ONLY a valid JSON object (no markdown, no backticks, no extra text):
{
  "overall_score": <number 1-10, one decimal, MUST be average of the 4 scores below>,
  "level": "<Beginner|Intermediate|Advanced|Expert, MUST follow rubric>",
  "interview_readiness": <number 1-100, MUST equal overall_score × 10>,
  "communication_score": <number 1-10, one decimal>,
  "confidence_score": <number 1-10, one decimal>,
  "eye_contact_score": <number 1-10, one decimal>,
  "content_score": <number 1-10, one decimal>,
  "brief_feedback": "<2 sentences: one specific strength observed, one specific area to improve>"
}`;

    const result = await model.generateContent([
      { inlineData: { mimeType: 'video/webm', data: base64Video } },
      { text: prompt }
    ]);

    const text = result.response.text().replace(/```json|```/g, '').trim();
    const parsed = JSON.parse(text);
    
    // Enforce consistency
    const avg = ((parsed.communication_score + parsed.confidence_score + parsed.eye_contact_score + parsed.content_score) / 4);
    parsed.overall_score = Math.round(avg * 10) / 10;
    parsed.interview_readiness = Math.round(parsed.overall_score * 10);
    if (parsed.overall_score >= 8.5) parsed.level = 'Expert';
    else if (parsed.overall_score >= 7.0) parsed.level = 'Advanced';
    else if (parsed.overall_score >= 5.0) parsed.level = 'Intermediate';
    else parsed.level = 'Beginner';
    
    return parsed;
  }, 'Quick analysis');
}

// FULL REPORT
async function fullReport(videoUrl, studentInfo) {
  if (!model) return null;
  return withRetry(async () => {
    const videoBuffer = await downloadVideo(videoUrl);
    const base64Video = videoBuffer.toString('base64');

    const prompt = `You are a strict but fair interview coach. Analyze this self-introduction video in detail.

Student: ${studentInfo.name || 'N/A'}, Roll: ${studentInfo.roll_no}, Tech: ${studentInfo.technology}, College: ${studentInfo.college || 'N/A'}

${SCORING_RUBRIC}

Watch the ENTIRE video carefully. Note specific moments, exact filler words with counts, specific phrases used.

Return ONLY a valid JSON object (no markdown, no backticks):
{
  "overall_score": <1-10, one decimal, MUST be average of communication.score, confidence.score, eye_contact.score, content.score>,
  "level": "<Beginner|Intermediate|Advanced|Expert, MUST follow rubric>",
  "interview_readiness": <1-100, MUST equal overall_score × 10>,

  "communication": {
    "score": <1-10>,
    "clarity": <1-10>,
    "vocabulary": <1-10>,
    "fluency": <1-10>,
    "grammar": <1-10>,
    "pace": <1-10>,
    "feedback": "<2-3 sentences with SPECIFIC observations from the video>",
    "filler_words": [{"word": "<exact word>", "count": <exact count>}],
    "strong_phrases": ["<actual phrase used by student>"]
  },

  "confidence": {
    "score": <1-10>,
    "voice_steadiness": <1-10>,
    "posture": <1-10>,
    "nervousness": <1-10>,
    "gestures": <1-10>,
    "feedback": "<2-3 sentences with SPECIFIC body language observations>"
  },

  "eye_contact": {
    "score": <1-10>,
    "contact_percentage": <0-100>,
    "pleasantness": <1-10>,
    "expression_match": <1-10>,
    "feedback": "<2-3 sentences about WHERE they look and WHEN they break contact>"
  },

  "content": {
    "score": <1-10>,
    "opening": <1-10>,
    "background": <1-10>,
    "skills_projects": <1-10>,
    "closing": <1-10>,
    "feedback": "<2-3 sentences about what was covered and what was missing>"
  },

  "strengths": ["<specific observed strength>", "<specific observed strength>", "<specific observed strength>", "<specific observed strength>"],
  "improvements": ["<specific actionable advice>", "<specific actionable advice>", "<specific actionable advice>", "<specific actionable advice>"],
  "summary": "<3-4 sentence honest overall assessment>"
}

Be SPECIFIC. Reference what you actually see and hear. Do NOT give generic feedback like "good communication skills" — say exactly what was good or bad.`;

    const result = await model.generateContent([
      { inlineData: { mimeType: 'video/webm', data: base64Video } },
      { text: prompt }
    ]);

    const text = result.response.text().replace(/```json|```/g, '').trim();
    const parsed = JSON.parse(text);
    
    // Enforce consistency between section scores and overall
    const cs = parsed.communication?.score || 5;
    const cos = parsed.confidence?.score || 5;
    const es = parsed.eye_contact?.score || 5;
    const cts = parsed.content?.score || 5;
    const avg = (cs + cos + es + cts) / 4;
    parsed.overall_score = Math.round(avg * 10) / 10;
    parsed.interview_readiness = Math.round(parsed.overall_score * 10);
    if (parsed.overall_score >= 8.5) parsed.level = 'Expert';
    else if (parsed.overall_score >= 7.0) parsed.level = 'Advanced';
    else if (parsed.overall_score >= 5.0) parsed.level = 'Intermediate';
    else parsed.level = 'Beginner';
    
    return parsed;
  }, 'Full report');
}

module.exports = { initGemini, quickAnalysis, fullReport };