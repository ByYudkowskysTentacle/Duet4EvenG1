// Mock for test/interactive/run.py: plays both the Anthropic Messages API and the
// G1 relay (hooks + channel WebSocket) on one port. When the channel says hello it
// sends one instruction; the fake model loads and calls the g1 reply tool; the
// permission prompt that opens is answered "allow" through the channel.
import http from 'node:http';
import { WebSocketServer } from 'ws';
const log = (...a) => console.log(new Date().toISOString().slice(11,23), ...a);
const PORT = Number(process.argv[2] || 47101);
const server = http.createServer((req, res) => {
  let b=''; req.on('data', d=>b+=d); req.on('end', () => {
    if (req.url.startsWith('/v1/messages')) return api(JSON.parse(b||'{}'), res);
    if (req.url === '/v1/hooks') { const j = JSON.parse(b); log('HOOK', j.hook_event_name, j.notification_type ?? '', req.headers.authorization); res.writeHead(200); return res.end(); }
    log('OTHER', req.method, req.url); res.writeHead(404); res.end();
  });
});
const state = {};
function text(m){ return JSON.stringify(m.messages ?? []); }
function api(r, res) {
  const all = text(r);
  const last = r.messages?.[r.messages.length-1];
  const lastStr = JSON.stringify(last ?? {});
  const tool = (r.tools ?? []).find(t => t.name.endsWith('__reply')) ?? { name: 'mcp__plugin_g1_g1__reply' };
  if (all.includes('<channel')) log('TOOLS', (r.tools??[]).map(t=>t.name).join(','));
  log('API', r.model, 'stream', !!r.stream, 'msgs', r.messages?.length, 'hasChannel', all.includes('<channel'), 'replyTool', tool?.name, 'lastHasToolResult', lastStr.includes('tool_result'));
  let content, stop;
  const names = (r.tools ?? []).map(t => t.name);
  const hasReply = names.includes('mcp__plugin_g1_g1__reply');
  const isMain = names.includes('Bash');
  if (isMain && all.includes('<channel') && !state.replied && lastStr.includes('tool_result') && state.replyCalled) { state.replied = true; content=[{type:'text', text:'Reply sent.'}]; stop='end_turn'; log('TOOL_RESULT', lastStr.slice(0,500)); }
  else if (isMain && all.includes('<channel') && hasReply && !state.replyCalled) { state.replyCalled = true; content=[{type:'tool_use', id:'toolu_reply1', name:'mcp__plugin_g1_g1__reply', input:{text:'hi from mock model'}}]; stop='tool_use'; log('CALL reply'); }
  else if (isMain && all.includes('<channel') && !hasReply && !state.searched && names.includes('ToolSearch')) { state.searched = true; content=[{type:'tool_use', id:'toolu_search1', name:'ToolSearch', input:{query:'select:mcp__plugin_g1_g1__reply'}}]; stop='tool_use'; log('CALL ToolSearch'); }
  else { content=[{type:'text', text:'ok'}]; stop='end_turn'; }
  const msg = {id:'msg_'+Date.now(), type:'message', role:'assistant', model:r.model, content:[], stop_reason:null, stop_sequence:null, usage:{input_tokens:1, output_tokens:1}};
  if (!r.stream) { res.writeHead(200, {'content-type':'application/json'}); return res.end(JSON.stringify({...msg, content, stop_reason: stop})); }
  res.writeHead(200, {'content-type':'text/event-stream'});
  const ev=(t,d)=>res.write(`event: ${t}\ndata: ${JSON.stringify({type:t,...d})}\n\n`);
  ev('message_start',{message:msg});
  content.forEach((c,i)=>{
    if (c.type==='text'){ ev('content_block_start',{index:i,content_block:{type:'text',text:''}}); ev('content_block_delta',{index:i,delta:{type:'text_delta',text:c.text}}); }
    else { ev('content_block_start',{index:i,content_block:{type:'tool_use',id:c.id,name:c.name,input:{}}}); ev('content_block_delta',{index:i,delta:{type:'input_json_delta',partial_json:JSON.stringify(c.input)}}); }
    ev('content_block_stop',{index:i});
  });
  ev('message_delta',{delta:{stop_reason:stop,stop_sequence:null},usage:{output_tokens:5}}); ev('message_stop',{}); res.end();
}
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, sock, head) => {
  log('UPGRADE', req.url, req.headers.authorization);
  wss.handleUpgrade(req, sock, head, ws => {
    ws.on('message', d => {
      const f = JSON.parse(d.toString()); log('FRAME', JSON.stringify(f));
      if (f.type==='hello') { ws.send(JSON.stringify({type:'hello_ok', session_id:f.session_id})); setTimeout(()=>{ log('SEND instruction'); ws.send(JSON.stringify({type:'instruction', message_id:'m1', text:'Please send me a short reply.'})); }, Number(process.env.DELAY||8000)); }
      if (f.type==='permission_request') { setTimeout(()=>{ log('SEND verdict allow', f.request.request_id); ws.send(JSON.stringify({type:'permission_verdict', request_id:f.request.request_id, behavior:'allow'})); }, 1500); }
    });
  });
});
server.listen(PORT, '127.0.0.1', () => log('listening', PORT));
