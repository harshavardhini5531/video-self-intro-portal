const https = require('https');
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY || '';
let anthropicReady = false;

function initAnthropic() {
  if (!ANTHROPIC_KEY) { console.warn('ANTHROPIC_API_KEY not set'); return false; }
  anthropicReady = true;
  console.log('Anthropic Claude initialized');
  return true;
}

function downloadVideo(url) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : require('http');
    client.get(url, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) return downloadVideo(res.headers.location).then(resolve).catch(reject);
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    }).on('error', reject);
  });
}

function extractFrames(videoBuffer) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vid-'));
  const vidPath = path.join(tmpDir, 'input.webm');
  fs.writeFileSync(vidPath, videoBuffer);
  try {
    execSync(`ffmpeg -i "${vidPath}" -vf "fps=0.2" -frames:v 6 -q:v 2 "${tmpDir}/frame_%02d.jpg" -y 2>/dev/null`, { timeout: 30000 });
  } catch (e) {
    try { execSync(`ffmpeg -i "${vidPath}" -vf "fps=0.5" -frames:v 4 -q:v 2 "${tmpDir}/frame_%02d.jpg" -y 2>/dev/null`, { timeout: 30000 }); } catch (e2) {}
  }
  const frames = [];
  for (let i = 1; i <= 6; i++) {
    const fp = path.join(tmpDir, `frame_${String(i).padStart(2, '0')}.jpg`);
    if (fs.existsSync(fp)) frames.push(fs.readFileSync(fp).toString('base64'));
  }
  try { fs.rmSync(tmpDir, { recursive: true }); } catch (e) {}
  return frames;
}

const SCORING_RUBRIC = `
STRICT SCORING RUBRIC:
9-10 (Exceptional): Professional-level. Zero filler words, perfect eye contact, strong voice, well-structured. Very rare.
7-8 (Good): Clear speech, mostly good eye contact, decent structure, some confidence.
5-6 (Average): Noticeable filler words (>5), grammatical errors, breaks eye contact, visible nervousness.
3-4 (Below Average): Heavy fillers, poor grammar, reads from notes, missing content sections, very nervous.
1-2 (Poor): Cannot form coherent sentences, extremely nervous, no structure.

LEVEL: >=8.5 Expert, >=7.0 Advanced, >=5.0 Intermediate, <5.0 Beginner
overall_score = average of communication, confidence, eye_contact, content scores
interview_readiness = overall_score x 10`;

async function anthropicAnalysis(videoUrl, studentInfo) {
  if (!anthropicReady) return null;
  try {
    console.log('Anthropic: downloading video for', studentInfo.roll_no);
    const videoBuffer = await downloadVideo(videoUrl);
    console.log('Anthropic: extracting frames...');
    const frames = extractFrames(videoBuffer);
    if (!frames.length) { console.error('Anthropic: no frames extracted'); return null; }
    console.log('Anthropic: got', frames.length, 'frames, sending to Claude...');

    const prompt = `You are a strict interview assessor. Analyze these frames from a self-introduction video.
Student: ${studentInfo.name || 'N/A'}, Roll: ${studentInfo.roll_no}, Tech: ${studentInfo.technology}

These are ${frames.length} frames extracted at regular intervals from the video. Evaluate the student's visual presence, body language, eye contact, confidence, and professionalism.

${SCORING_RUBRIC}

Return ONLY valid JSON (no markdown, no backticks):
{
  "overall_score": <1-10, one decimal>,
  "level": "<Beginner|Intermediate|Advanced|Expert>",
  "interview_readiness": <1-100>,
  "communication": {"score":<1-10>,"feedback":"<2-3 sentences>"},
  "confidence": {"score":<1-10>,"feedback":"<2-3 sentences>"},
  "eye_contact": {"score":<1-10>,"contact_percentage":<0-100>,"feedback":"<2-3 sentences>"},
  "content": {"score":<1-10>,"feedback":"<2-3 sentences>"},
  "strengths": ["<s1>","<s2>","<s3>"],
  "improvements": ["<i1>","<i2>","<i3>"],
  "summary": "<3-4 sentence assessment>"
}`;

    const content = [];
    frames.forEach((f) => {
      content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: f } });
    });
    content.push({ type: 'text', text: prompt });

    const body = JSON.stringify({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 2000,
      messages: [{ role: 'user', content }]
    });

    const result = await new Promise((resolve, reject) => {
      const req = https.request({
        hostname: 'api.anthropic.com', path: '/v1/messages', method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': ANTHROPIC_KEY,
          'anthropic-version': '2023-06-01'
        }
      }, (res) => {
        let data = '';
        res.on('data', c => data += c);
        res.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { console.error('Anthropic parse error:', data.slice(0, 500)); reject(e); } });
      });
      req.on('error', reject);
      req.write(body);
      req.end();
    });

    if (result.error) { console.error('Anthropic API error:', result.error.message); return null; }

    const text = (result.content?.[0]?.text || '').replace(/```json|```/g, '').trim();
    const parsed = JSON.parse(text);

    const cs = parsed.communication?.score || 5, cos = parsed.confidence?.score || 5;
    const es = parsed.eye_contact?.score || 5, cts = parsed.content?.score || 5;
    const avg = (cs + cos + es + cts) / 4;
    parsed.overall_score = Math.round(avg * 10) / 10;
    parsed.interview_readiness = Math.round(parsed.overall_score * 10);
    if (parsed.overall_score >= 8.5) parsed.level = 'Expert';
    else if (parsed.overall_score >= 7.0) parsed.level = 'Advanced';
    else if (parsed.overall_score >= 5.0) parsed.level = 'Intermediate';
    else parsed.level = 'Beginner';

    console.log('Anthropic: done for', studentInfo.roll_no, '- score:', parsed.overall_score);
    return parsed;
  } catch (err) {
    console.error('Anthropic analysis error:', err.message);
    return null;
  }
}

module.exports = { initAnthropic, anthropicAnalysis };