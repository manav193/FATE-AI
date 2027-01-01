export interface AuthUser{id:string;email:string;displayName:string;status:string;createdAt:string;updatedAt:string;lastLoginAt?:string}
export type WorkspaceRole="owner"|"admin"|"member"|"viewer";
export interface AuthWorkspace{id:string;name:string;slug:string;status:string;role:WorkspaceRole;createdAt:string;updatedAt:string}
export interface SessionState{user:AuthUser;workspace:AuthWorkspace;csrfToken:string;expiresAt:string;idleExpiresAt:string}
export interface ActiveSession{id:string;current:boolean;device:string;createdAt:string;lastSeenAt:string;expiresAt:string}
let csrfToken="";
export const BACKEND_UNCONNECTED_ERROR="Backend API is not connected on this deployment. Deploy the Node backend or configure /api rewrites.";
export const BACKEND_TIMEOUT_ERROR="Backend timed out or is waking up from cold start. Please wait a few seconds and try again.";
export const BACKEND_UNAVAILABLE_ERROR="Backend service is temporarily unavailable or waking up. Please try again in a few seconds.";

const AUTH_REQUEST_TIMEOUT_MS=25_000;
const COLD_START_RETRY_DELAY_MS=1_500;

function configuredApiBaseUrl():string{
  const meta=import.meta as unknown as {env?:{VITE_API_BASE_URL?:string}};
  return (meta.env?.VITE_API_BASE_URL||"").trim().replace(/\/+$/,"");
}

function resolveApiInput(input:RequestInfo|URL):RequestInfo|URL{
  const base=configuredApiBaseUrl();
  if(!base||typeof input!=="string"||!input.startsWith("/"))return input;
  return `${base}${input}`;
}

function requestCredentials():RequestCredentials{
  return configuredApiBaseUrl()?"include":"same-origin";
}

function isTransientGatewayStatus(status:number):boolean{
  return status===502||status===503||status===504||status===408;
}

async function fetchWithTimeout(input:RequestInfo|URL,init:RequestInit,timeoutMs=AUTH_REQUEST_TIMEOUT_MS):Promise<Response>{
  if(init.signal)return fetch(input,init);
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),timeoutMs);
  try{
    return await fetch(input,{...init,signal:controller.signal});
  }finally{
    clearTimeout(timer);
  }
}

export async function parseApiJson<T>(response:Response,fallbackError:string):Promise<T&{error?:string}>{
  const contentType=(response.headers.get("content-type")||"").toLowerCase();
  const raw=await response.text();
  const trimmed=raw.trim();
  if(!trimmed){
    if(response.status===408||response.status===504)throw new Error(BACKEND_TIMEOUT_ERROR);
    if(response.status===502||response.status===503)throw new Error(BACKEND_UNAVAILABLE_ERROR);
    if(response.status===404||response.status===405)throw new Error(BACKEND_UNCONNECTED_ERROR);
    return {} as T&{error?:string};
  }
  const looksJson=contentType.includes("application/json")||trimmed.startsWith("{")||trimmed.startsWith("[");
  if(!looksJson){
    if(response.status===408||response.status===504)throw new Error(BACKEND_TIMEOUT_ERROR);
    if(response.status===502||response.status===503)throw new Error(BACKEND_UNAVAILABLE_ERROR);
    if(response.status===404||response.status===405||trimmed.startsWith("<"))throw new Error(BACKEND_UNCONNECTED_ERROR);
    throw new Error(fallbackError);
  }
  try{
    return JSON.parse(raw) as T&{error?:string};
  }catch{
    if(response.status===408||response.status===504)throw new Error(BACKEND_TIMEOUT_ERROR);
    if(response.status===502||response.status===503)throw new Error(BACKEND_UNAVAILABLE_ERROR);
    if(response.status===404||response.status===405)throw new Error(BACKEND_UNCONNECTED_ERROR);
    throw new Error(fallbackError);
  }
}

export function setCsrfToken(value:string){csrfToken=value;}
export async function apiFetch(input:RequestInfo|URL,init:RequestInit={}){
  const method=(init.method||"GET").toUpperCase(),headers=new Headers(init.headers);
  if(!["GET","HEAD","OPTIONS"].includes(method)&&csrfToken)headers.set("x-csrf-token",csrfToken);
  const response=await fetch(resolveApiInput(input),{...init,headers,credentials:requestCredentials()});
  if(response.status===401&&typeof window!=="undefined")window.dispatchEvent(new CustomEvent("fate-session-expired"));
  return response;
}
async function json<T>(path:string,init?:RequestInit){
  const response=await apiFetch(path,init);
  const body=await parseApiJson<T>(response,"Request failed");
  if(!response.ok)throw new Error(body.error||(response.status===404?BACKEND_UNCONNECTED_ERROR:"Request failed"));
  return body;
}
export async function currentSession(options:{retryOnColdStart?:boolean;timeoutMs?:number;retryDelayMs?:number}={}){
  const retryOnColdStart=options.retryOnColdStart??true;
  const timeoutMs=options.timeoutMs??AUTH_REQUEST_TIMEOUT_MS;
  const retryDelayMs=options.retryDelayMs??COLD_START_RETRY_DELAY_MS;
  for(let attempt=0;attempt<(retryOnColdStart?2:1);attempt+=1){
    try{
      const response=await fetchWithTimeout(resolveApiInput("/api/auth/session"),{credentials:requestCredentials()},timeoutMs);
      if(isTransientGatewayStatus(response.status)&&attempt===0&&retryOnColdStart){
        await new Promise((resolve)=>setTimeout(resolve,retryDelayMs));
        continue;
      }
      if(!response.ok)return null;
      const contentType=(response.headers.get("content-type")||"").toLowerCase();
      if(!contentType.includes("application/json"))return null;
      const body=await response.json() as Partial<SessionState>;
      if(!body.user||!body.workspace||!body.csrfToken)return null;
      setCsrfToken(body.csrfToken);
      return body as SessionState;
    }catch{
      if(attempt===0&&retryOnColdStart){
        await new Promise((resolve)=>setTimeout(resolve,retryDelayMs));
        continue;
      }
      return null;
    }
  }
  return null;
}
export async function authenticate(mode:"login"|"register",values:{email:string;password:string;displayName?:string},options:{retryOnColdStart?:boolean;timeoutMs?:number;retryDelayMs?:number}={}){
  const retryOnColdStart=options.retryOnColdStart??true;
  const timeoutMs=options.timeoutMs??AUTH_REQUEST_TIMEOUT_MS;
  const retryDelayMs=options.retryDelayMs??COLD_START_RETRY_DELAY_MS;
  let response:Response|null=null;
  let lastError:unknown=null;
  for(let attempt=0;attempt<(retryOnColdStart?2:1);attempt+=1){
    try{
      response=await fetchWithTimeout(resolveApiInput(`/api/auth/${mode}`),{method:"POST",headers:{"content-type":"application/json"},credentials:requestCredentials(),body:JSON.stringify(values)},timeoutMs);
      if(isTransientGatewayStatus(response.status)&&attempt===0&&retryOnColdStart){
        await new Promise((resolve)=>setTimeout(resolve,retryDelayMs));
        continue;
      }
      break;
    }catch(error){
      lastError=error;
      if(attempt===0&&retryOnColdStart){
        await new Promise((resolve)=>setTimeout(resolve,retryDelayMs));
        continue;
      }
      if(error instanceof DOMException&&error.name==="AbortError"){
        throw new Error(BACKEND_TIMEOUT_ERROR);
      }
      throw new Error(BACKEND_UNCONNECTED_ERROR);
    }
  }
  if(!response){
    if(lastError instanceof DOMException&&lastError.name==="AbortError")throw new Error(BACKEND_TIMEOUT_ERROR);
    throw new Error(BACKEND_UNCONNECTED_ERROR);
  }
  const body=await parseApiJson<Partial<SessionState>>(response,"Authentication failed");
  if(!response.ok||!body.user||!body.workspace||!body.csrfToken)throw new Error(body.error||(response.status===404?BACKEND_UNCONNECTED_ERROR:"Authentication failed"));
  setCsrfToken(body.csrfToken);
  return body as SessionState;
}
export async function logout(){const response=await apiFetch("/api/auth/logout",{method:"POST",headers:{"content-type":"application/json"},body:"{}"});if(!response.ok)throw new Error("Logout failed");setCsrfToken("");}
export async function logoutAll(includeCurrent=true){await json("/api/auth/logout-all",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({includeCurrent})});if(includeCurrent)setCsrfToken("");}
export async function listWorkspaces(){return json<{workspaces:AuthWorkspace[];activeWorkspaceId:string}>("/api/workspaces");}
export async function createWorkspace(name:string){return(await json<{workspace:AuthWorkspace}>("/api/workspaces",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name})})).workspace;}
export async function switchWorkspace(id:string){return(await json<{workspace:AuthWorkspace}>(`/api/workspaces/${id}/switch`,{method:"POST",headers:{"content-type":"application/json"},body:"{}"})).workspace;}
export async function listSessions(){return(await json<{sessions:ActiveSession[]}>("/api/auth/sessions")).sessions;}
export async function revokeSession(id:string){await json(`/api/auth/sessions/${id}`,{method:"DELETE"});}
export async function changePassword(currentPassword:string,newPassword:string){const state=await json<SessionState>("/api/auth/password",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({currentPassword,newPassword})});setCsrfToken(state.csrfToken);return state;}
export async function deleteAccount(password:string){await json("/api/auth/account",{method:"DELETE",headers:{"content-type":"application/json"},body:JSON.stringify({password,confirmation:"DELETE MY ACCOUNT"})});setCsrfToken("");}
