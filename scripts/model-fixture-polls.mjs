// Local-only OpenAI fixture for the frontend poll/badge regression smoke.
import { createServer } from 'node:http';
createServer(async (req, res) => {
  const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
  const system = body.messages?.[0]?.content ?? '';
  res.setHeader('content-type', 'application/json');
  if (system.startsWith('Extract event') && body.messages[1].content.includes('Fully planned')) {
    return res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({extracted:{location:'Riverside Park',eventTime:'2027-01-15T21:00:00Z',description:'Picnic'}})}, finish_reason:'stop'}]}));
  }
  if (system.startsWith('Analyze planning') && body.messages[1].content.includes('I can bring the cooler.')) {
    const request = JSON.parse(body.messages[1].content);
    if (request.message === 'I can bring the cooler.') {
      const [id] = request.emojis.find(([,name]) => name === 'bringing_gear');
      return res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({emojis:[{emojiId:id,confidence:0.91,quote:'bring the cooler'}]})},finish_reason:'stop'}]}));
    }
  }
  res.statusCode = process.env.FIXTURE_AUTH_ERROR === '1' ? 401 : 429;
  res.end(JSON.stringify({error:{message:'Fixture: provider unavailable'}}));
}).listen(39131,'127.0.0.1');
