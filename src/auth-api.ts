export interface AuthUser{id:string;email:string;displayName:string;status:string;createdAt:string;updatedAt:string;lastLoginAt?:string}
export type WorkspaceRole="owner"|"admin"|"member"|"viewer";
export interface AuthWorkspace{id:string;name:string;slug:string;status:string;role:WorkspaceRole;createdAt:string;updatedAt:string}
export interface SessionState{user:AuthUser;workspace:AuthWorkspace;csrfToken:string;expiresAt:string;idleExpiresAt:string}
export interface ActiveSession{id:string;current:boolean;device:string;createdAt:string;lastSeenAt:string;expiresAt:string}
let csrfToken="";
export function setCsrfToken(value:string){csrfToken=value;}
export async function apiFetch(input:RequestInfo|URL,init:RequestInit={}){const method=(init.method||"GET").toUpperCase(),headers=new Headers(init.headers);if(!["GET","HEAD","OPTIONS"].includes(method)&&csrfToken)headers.set("x-csrf-token",csrfToken);const response=await fetch(input,{...init,headers,credentials:"same-origin"});if(response.status===401&&typeof window!=="undefined")window.dispatchEvent(new CustomEvent("fate-session-expired"));return response;}
async function json<T>(path:string,init?:RequestInit){const response=await apiFetch(path,init),body=await response.json().catch(()=>({})) as T&{error?:string};if(!response.ok)throw new Error(body.error||"Request failed");return body;}
export async function currentSession(){const response=await fetch("/api/auth/session",{credentials:"same-origin"});if(!response.ok)return null;const body=await response.json() as SessionState;setCsrfToken(body.csrfToken);return body;}
export async function authenticate(mode:"login"|"register",values:{email:string;password:string;displayName?:string}){const response=await fetch(`/api/auth/${mode}`,{method:"POST",headers:{"content-type":"application/json"},credentials:"same-origin",body:JSON.stringify(values)}),body=await response.json() as Partial<SessionState>&{error?:string};if(!response.ok||!body.user||!body.workspace||!body.csrfToken)throw new Error(body.error||"Authentication failed");setCsrfToken(body.csrfToken);return body as SessionState;}
export async function logout(){const response=await apiFetch("/api/auth/logout",{method:"POST",headers:{"content-type":"application/json"},body:"{}"});if(!response.ok)throw new Error("Logout failed");setCsrfToken("");}
export async function logoutAll(includeCurrent=true){await json("/api/auth/logout-all",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({includeCurrent})});if(includeCurrent)setCsrfToken("");}
export async function listWorkspaces(){return json<{workspaces:AuthWorkspace[];activeWorkspaceId:string}>("/api/workspaces");}
export async function createWorkspace(name:string){return(await json<{workspace:AuthWorkspace}>("/api/workspaces",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name})})).workspace;}
export async function switchWorkspace(id:string){return(await json<{workspace:AuthWorkspace}>(`/api/workspaces/${id}/switch`,{method:"POST",headers:{"content-type":"application/json"},body:"{}"})).workspace;}
export async function listSessions(){return(await json<{sessions:ActiveSession[]}>("/api/auth/sessions")).sessions;}
export async function revokeSession(id:string){await json(`/api/auth/sessions/${id}`,{method:"DELETE"});}
export async function changePassword(currentPassword:string,newPassword:string){const state=await json<SessionState>("/api/auth/password",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({currentPassword,newPassword})});setCsrfToken(state.csrfToken);return state;}
export async function deleteAccount(password:string){await json("/api/auth/account",{method:"DELETE",headers:{"content-type":"application/json"},body:JSON.stringify({password,confirmation:"DELETE MY ACCOUNT"})});setCsrfToken("");}
