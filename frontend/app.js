// ─── Configuración ───────────────────────────────────────────────────────────
// La genera scripts/deploy.sh en config.js desde los outputs de Terraform.
// A propósito no hay valores por defecto: si falta la configuración la app no
// arranca, en lugar de apuntar en silencio a la cuenta AWS equivocada.
const CFG = window.APP_CONFIG || null;

if (!CFG || !CFG.apiUrl || !CFG.clientId) {
    document.addEventListener("DOMContentLoaded", () => {
        document.body.style.visibility = "visible";
        document.body.innerHTML =
            '<div style="font-family:system-ui;background:#0a0f1e;color:#f1f5f9;min-height:100vh;padding:48px;">' +
            '<h1 style="font-size:18px;color:#f472b6;margin:0 0 10px;">Configuración no encontrada</h1>' +
            '<p style="font-size:14px;color:#94a3b8;margin:0;">Falta <code>config.js</code> o está incompleto. ' +
            'Se genera al desplegar con <code>./scripts/deploy.sh frontend</code>.</p></div>';
    });
    throw new Error("config.js ausente o incompleto");
}

const API_URL     = CFG.apiUrl;
const COGNITO_URL = CFG.cognitoUrl;
const CLIENT_ID   = CFG.clientId;

// Inyecta en el HTML los valores que dependen de la cuenta: el ARN del rol de
// la Lambda en la trust policy de la guía y el nombre del rol de lectura.
function applyConfigToDom() {
    const pre = document.getElementById("trust-policy-json");
    if (pre) {
        pre.textContent = JSON.stringify({
            Version: "2012-10-17",
            Statement: [{
                Effect: "Allow",
                Principal: { AWS: CFG.lambdaRoleArn },
                Action: "sts:AssumeRole",
            }],
        }, null, 4);
    }
    document.querySelectorAll('[data-cfg="readerRole"]').forEach(el => {
        el.textContent = CFG.readerRoleName;
    });
}

// ─── Auth ─────────────────────────────────────────────────────────────────────

// Se envía el id_token a la API porque es el único que lleva el claim `email`.
// El backend lo necesita para saber QUIÉN ejecuta cada acción (registro de
// actividad) y es también el token que espera el authorizer JWT de API Gateway.
function getToken() { return localStorage.getItem("id_token") || localStorage.getItem("access_token"); }

function saveTokens(accessToken, idToken, expiresIn, refreshToken) {
    localStorage.setItem("access_token", accessToken);
    localStorage.setItem("id_token", idToken);
    localStorage.setItem("token_expiry", Date.now() + expiresIn * 1000);
    // Cognito no devuelve refresh_token al renovar: solo se guarda si viene uno nuevo
    if (refreshToken) localStorage.setItem("refresh_token", refreshToken);
}

function clearTokens() {
    localStorage.removeItem("access_token");
    localStorage.removeItem("id_token");
    localStorage.removeItem("token_expiry");
    localStorage.removeItem("refresh_token");
}

// Renueva la sesión con el refresh token (validez 30 días) sin pedir la contraseña.
// Devuelve true si lo consiguió.
async function refreshSession() {
    const refreshToken = localStorage.getItem("refresh_token");
    if (!refreshToken) return false;
    try {
        const data = await cognitoRequest("AWSCognitoIdentityProviderService.InitiateAuth", {
            AuthFlow: "REFRESH_TOKEN_AUTH",
            ClientId: CLIENT_ID,
            AuthParameters: { REFRESH_TOKEN: refreshToken },
        });
        const t = data.AuthenticationResult;
        if (!t || !t.AccessToken) return false;
        saveTokens(t.AccessToken, t.IdToken, t.ExpiresIn, t.RefreshToken || refreshToken);
        return true;
    } catch {
        return false;
    }
}

// Vigila la caducidad en segundo plano. Como todas las llamadas leen getToken()
// desde localStorage en el momento de ejecutarse, al renovar aquí se benefician
// todas sin tener que modificarlas.
let _sessionKeeper = null;

function startSessionKeeper() {
    if (_sessionKeeper) return;
    _sessionKeeper = setInterval(async () => {
        const expiry = parseInt(localStorage.getItem("token_expiry") || "0");
        if (!expiry) return;
        if (expiry - Date.now() < 600000) {            // quedan menos de 10 minutos
            const ok = await refreshSession();
            if (!ok) { clearTokens(); showAuthScreen("login"); }
        }
    }, 120000);                                        // comprueba cada 2 minutos
}

function isTokenValid() {
    const expiry = localStorage.getItem("token_expiry");
    return expiry && Date.now() < parseInt(expiry);
}

function getUserEmail() {
    const idToken = localStorage.getItem("id_token");
    if (!idToken) return null;
    try { return JSON.parse(atob(idToken.split(".")[1])).email; }
    catch { return null; }
}

async function cognitoRequest(target, body) {
    const response = await fetch(COGNITO_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-amz-json-1.1", "X-Amz-Target": target },
        body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw data;
    return data;
}

async function login(email, password) {
    const data = await cognitoRequest("AWSCognitoIdentityProviderService.InitiateAuth", {
        AuthFlow: "USER_PASSWORD_AUTH",
        ClientId: CLIENT_ID,
        AuthParameters: { USERNAME: email, PASSWORD: password },
    });
    if (data.ChallengeName === "NEW_PASSWORD_REQUIRED") {
        return { challenge: "NEW_PASSWORD_REQUIRED", session: data.Session, username: email };
    }
    const t = data.AuthenticationResult;
    saveTokens(t.AccessToken, t.IdToken, t.ExpiresIn, t.RefreshToken);
    return { success: true };
}

async function register(email, password) {
    await cognitoRequest("AWSCognitoIdentityProviderService.SignUp", {
        ClientId: CLIENT_ID,
        Username: email,
        Password: password,
        UserAttributes: [{ Name: "email", Value: email }],
    });
    return { success: true };
}

async function confirmCode(email, code) {
    await cognitoRequest("AWSCognitoIdentityProviderService.ConfirmSignUp", {
        ClientId: CLIENT_ID,
        Username: email,
        ConfirmationCode: code,
    });
    return { success: true };
}

async function setNewPassword(username, newPassword, session) {
    const data = await cognitoRequest("AWSCognitoIdentityProviderService.RespondToAuthChallenge", {
        ClientId: CLIENT_ID,
        ChallengeName: "NEW_PASSWORD_REQUIRED",
        Session: session,
        ChallengeResponses: { USERNAME: username, NEW_PASSWORD: newPassword },
    });
    const t = data.AuthenticationResult;
    saveTokens(t.AccessToken, t.IdToken, t.ExpiresIn, t.RefreshToken);
    return { success: true };
}

function logout() { clearTokens(); showAuthScreen("login"); }

// ─── Init ─────────────────────────────────────────────────────────────────────

window.addEventListener("load", async () => {
    if (!isTokenValid()) {
        // Caducó, pero si el refresh token sigue vivo se entra sin pedir contraseña
        const renewed = await refreshSession();
        if (!renewed) {
            showAuthScreen("login");
            document.body.style.visibility = "visible";
            return;
        }
    }
    const email = getUserEmail();
    if (email) {
        document.getElementById("user-email").textContent = email;
        document.getElementById("user-info").style.display = "flex";
    }
    document.body.style.visibility = "visible";
    initApp();
});

async function initApp() {
    document.getElementById("auth-screen").style.display = "none";
    document.getElementById("app-screen").style.display = "block";
    applyConfigToDom();
    startSessionKeeper();
    await _fetchAccounts();
    navigate("home");
}

async function _fetchAccounts() {
    try {
        const response = await fetch(`${API_URL}/accounts`, {
            headers: { "Authorization": `Bearer ${getToken()}` },
        });
        if (!response.ok) return;
        const data = await response.json();
        _accountsData = (data.groups || []).map(g => ({
            ...g,
            accounts: g.accounts.filter(a => a.account_id !== "PROFILE"),
        }));
        populateAccountSelect(_accountsData);
    } catch (err) {}
}

// ─── Auth screen ──────────────────────────────────────────────────────────────

let _pendingEmail = "", _pendingSession = "", _pendingUsername = "";

function showAuthScreen(view) {
    document.getElementById("auth-screen").style.display = "flex";
    document.getElementById("app-screen").style.display = "none";
    ["view-login", "view-register", "view-confirm", "view-newpassword", "view-resetpwd"].forEach(id => {
        document.getElementById(id).style.display = "none";
    });
    document.getElementById("view-" + view).style.display = "block";
    document.getElementById("auth-error").style.display = "none";
}

function showAuthError(msg) {
    const el = document.getElementById("auth-error");
    el.textContent = msg;
    el.style.display = "block";
}

async function submitLogin() {
    const email = document.getElementById("login-email").value.trim();
    const password = document.getElementById("login-password").value;
    const btn = document.getElementById("login-btn");
    if (!email || !password) { showAuthError("Completa todos los campos."); return; }
    btn.disabled = true; btn.textContent = "Iniciando sesión...";
    document.getElementById("auth-error").style.display = "none";
    try {
        const result = await login(email, password);
        if (result.challenge === "NEW_PASSWORD_REQUIRED") {
            _pendingSession = result.session;
            _pendingUsername = result.username;
            showAuthScreen("newpassword");
            return;
        }
        const userEmail = getUserEmail();
        if (userEmail) {
            document.getElementById("user-email").textContent = userEmail;
            document.getElementById("user-info").style.display = "flex";
        }
        initApp();
    } catch (err) {
        showAuthError(_translateCognitoError(err.message));
    } finally {
        btn.disabled = false; btn.textContent = "Iniciar sesión";
    }
}

async function submitRegister() {
    const email = document.getElementById("reg-email").value.trim();
    const password = document.getElementById("reg-password").value;
    const btn = document.getElementById("register-btn");
    if (!email || !password) { showAuthError("Completa todos los campos."); return; }
    if (!email.toLowerCase().endsWith("@altostratus.es")) { showAuthError("Solo se permiten correos @altostratus.es"); return; }
    if (password.length < 8) { showAuthError("La contraseña debe tener al menos 8 caracteres."); return; }
    btn.disabled = true; btn.textContent = "Registrando...";
    document.getElementById("auth-error").style.display = "none";
    try {
        await register(email, password);
        _pendingEmail = email;
        showAuthScreen("confirm");
    } catch (err) {
        const msg = err.message || "";
        if (msg.includes("altostratus")) showAuthError("Solo se permiten correos @altostratus.es");
        else if (msg.includes("already exists")) showAuthError("Este correo ya está registrado.");
        else showAuthError(msg || "Error al registrarse.");
    } finally {
        btn.disabled = false; btn.textContent = "Crear cuenta";
    }
}

async function submitConfirm() {
    const code = document.getElementById("confirm-code").value.trim();
    const btn = document.getElementById("confirm-btn");
    if (!code) { showAuthError("Ingresa el código de verificación."); return; }
    btn.disabled = true; btn.textContent = "Verificando...";
    document.getElementById("auth-error").style.display = "none";
    try {
        await confirmCode(_pendingEmail, code);
        showAuthScreen("login");
        document.getElementById("login-email").value = _pendingEmail;
    } catch (err) {
        showAuthError(err.message || "Código incorrecto.");
    } finally {
        btn.disabled = false; btn.textContent = "Verificar";
    }
}

async function submitNewPassword() {
    const password = document.getElementById("newpwd-password").value;
    const btn = document.getElementById("newpwd-btn");
    if (!password || password.length < 8) { showAuthError("Mínimo 8 caracteres."); return; }
    btn.disabled = true; btn.textContent = "Guardando...";
    try {
        await setNewPassword(_pendingUsername, password, _pendingSession);
        const userEmail = getUserEmail();
        if (userEmail) {
            document.getElementById("user-email").textContent = userEmail;
            document.getElementById("user-info").style.display = "flex";
        }
        initApp();
    } catch (err) {
        showAuthError(err.message || "Error al cambiar contraseña.");
    } finally {
        btn.disabled = false; btn.textContent = "Guardar contraseña";
    }
}

// ─── Accounts ─────────────────────────────────────────────────────────────────

let _accountsData = [];
let _editingAccount = null;
let _profilesCache = {};

async function loadAccounts() {
    const container = document.getElementById("accounts-container");
    container.innerHTML = `<p style="color:var(--text-secondary); font-size:14px;">Cargando cuentas...</p>`;
    try {
        const response = await fetch(`${API_URL}/accounts`, {
            headers: { "Authorization": `Bearer ${getToken()}` },
        });
        if (response.status === 401) { clearTokens(); showAuthScreen("login"); return; }
        const data = await response.json();
        _accountsData = (data.groups || []).map(g => ({
            ...g,
            accounts: g.accounts.filter(a => a.account_id !== "PROFILE"),
        }));
        _profilesCache = {};
        renderAccounts(_accountsData);
        populateAccountSelect(_accountsData);
    } catch (err) {
        container.innerHTML = `<p style="color:#f472b6; font-size:14px;">Error al cargar las cuentas.</p>`;
    }
}

function renderAccounts(groups) {
    const container = document.getElementById("accounts-container");
    window._openGroups = window._openGroups || {};
    if (groups.length === 0) {
        container.innerHTML = `<p style="color:var(--text-secondary); font-size:14px;">No hay cuentas registradas.</p>`;
        return;
    }

    const cmcColors = { esencial: "#6B7280", avanzado: "#0166ff", gestionado: "#10b981" };
    const cmcLabels = { esencial: "Esencial", avanzado: "Avanzado", gestionado: "Gestionado" };

    const html = groups.map(group => {
        const color      = group.accounts[0]?.color || "#0166ff";
        const colorAlpha = color + "18";
        const profile    = _profilesCache[group.group_id] || {};
        const cmcLevel   = profile.cmc_level || "";
        const cmcColor   = cmcColors[cmcLevel] || "#6B7280";
        const hasTerraform = profile.iac === "Terraform";

        const badges = [
            cmcLevel ? `<span style="font-size:11px; background:${cmcColor}22; color:${cmcColor}; border:1px solid ${cmcColor}44; padding:2px 8px; border-radius:10px; font-weight:600;">${cmcLabels[cmcLevel]}</span>` : "",
            hasTerraform ? `<span style="font-size:11px; background:rgba(124,58,237,0.15); color:#a78bfa; border:1px solid rgba(124,58,237,0.3); padding:2px 8px; border-radius:10px;">Terraform</span>` : "",
        ].filter(Boolean).join("");

        return `
        <div style="margin-bottom:12px; border:1px solid var(--border); border-radius:12px; overflow:hidden;">
            <div onclick="toggleGroup('${group.group_id}')" style="display:flex; align-items:center; gap:10px; padding:14px 18px; cursor:pointer; background:${colorAlpha}; border-left:4px solid ${color}; user-select:none;">
                <span id="arrow-${group.group_id}" style="font-size:12px; color:var(--text-secondary); transition:transform .2s;">▶</span>
                <span style="font-size:16px;">🏢</span>
                <h3 style="font-size:14px; font-weight:600; color:var(--text-primary); margin:0; flex:1;">${group.group_name}</h3>
                <div style="display:flex; align-items:center; gap:6px;">
                    ${badges}
                    <span style="font-size:11px; color:var(--text-secondary); background:rgba(255,255,255,0.05); border:1px solid var(--border); padding:2px 8px; border-radius:10px;">${group.accounts.length} cuenta${group.accounts.length !== 1 ? "s" : ""}</span>
                <button onclick="event.stopPropagation(); openProfile('${group.group_id}', '${group.group_name}')" style="font-size:11px; background:rgba(16,185,129,0.1); border:1px solid rgba(16,185,129,0.3); color:#34d399; padding:3px 10px; border-radius:6px; cursor:pointer;">📋 Perfil</button>
                    <button onclick="event.stopPropagation(); openAddAccountInGroup('${group.group_id}', '${group.group_name}')" style="font-size:11px; background:rgba(1,102,255,0.1); border:1px solid rgba(1,102,255,0.3); color:#60a5fa; padding:3px 10px; border-radius:6px; cursor:pointer;">+ Cuenta</button>
                    <button onclick="event.stopPropagation(); openEditGroup('${group.group_id}', '${group.group_name}')" style="font-size:11px; background:rgba(255,255,255,0.05); border:1px solid var(--border); color:var(--text-secondary); padding:3px 10px; border-radius:6px; cursor:pointer;">✏️</button>
                    <button onclick="event.stopPropagation(); deleteGroup('${group.group_id}', '${group.group_name}')" style="font-size:11px; background:rgba(242,14,112,0.1); border:1px solid rgba(242,14,112,0.3); color:#f472b6; padding:3px 10px; border-radius:6px; cursor:pointer;">🗑️</button>
                </div>
            </div>
            <div id="group-${group.group_id}" style="display:none;">
                <table style="width:100%; border-collapse:collapse;">
                    <thead>
                        <tr style="background:#0a0f1e;">
                            <th style="padding:8px 18px; text-align:left; font-size:11px; font-weight:600; color:var(--text-secondary); text-transform:uppercase; letter-spacing:.05em;">Account Name</th>
                            <th style="padding:8px 18px; text-align:left; font-size:11px; font-weight:600; color:var(--text-secondary); text-transform:uppercase; letter-spacing:.05em;">Account ID</th>
                            <th style="padding:8px 18px; text-align:left; font-size:11px; font-weight:600; color:var(--text-secondary); text-transform:uppercase; letter-spacing:.05em;">Alias</th>
                            <th style="padding:8px 18px; text-align:left; font-size:11px; font-weight:600; color:var(--text-secondary); text-transform:uppercase; letter-spacing:.05em;">Región</th>
                            <th style="padding:8px 18px; text-align:left; font-size:11px; font-weight:600; color:var(--text-secondary); text-transform:uppercase; letter-spacing:.05em;">Acciones</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${group.accounts.map(acc => `
                        <tr style="border-top:1px solid var(--border);">
                            <td style="padding:11px 18px; font-size:13px; font-weight:500; color:var(--text-primary);">${acc.account_name}</td>
                            <td style="padding:11px 18px; font-size:12px; color:var(--text-secondary); font-family:monospace;">${acc.account_id}</td>
                            <td style="padding:11px 18px; font-size:13px; color:var(--text-secondary);">${acc.alias || "—"}</td>
                            <td style="padding:11px 18px; font-size:13px; color:var(--text-secondary);">${acc.default_region}</td>
                            <td style="padding:11px 18px; display:flex; gap:8px;">
                                <button onclick="openEditAccount('${group.group_id}', '${acc.account_id}')" style="font-size:12px; background:rgba(1,102,255,0.15); border:1px solid rgba(1,102,255,0.3); color:#60a5fa; padding:4px 10px; border-radius:6px; cursor:pointer;">Editar</button>
                                <button onclick="deleteAccount('${group.group_id}', '${acc.account_id}', '${acc.account_name}')" style="font-size:12px; background:rgba(242,14,112,0.1); border:1px solid rgba(242,14,112,0.3); color:#f472b6; padding:4px 10px; border-radius:6px; cursor:pointer;">Eliminar</button>
                            </td>
                        </tr>`).join("")}
                    </tbody>
                </table>
            </div>
        </div>`;
    }).join("");

    container.innerHTML = html;
}

function toggleGroup(groupId) {
    const panel = document.getElementById(`group-${groupId}`);
    const arrow = document.getElementById(`arrow-${groupId}`);
    const open  = panel.style.display !== "none";
    panel.style.display   = open ? "none" : "block";
    arrow.style.transform = open ? "" : "rotate(90deg)";
    window._openGroups[groupId] = !open;
}

function populateAccountSelect(groups) {
    // Construye lista plana para el buscador
    window._allAccounts = [];
    groups.forEach(group => {
        group.accounts.forEach(acc => {
            window._allAccounts.push({
                label:          `${acc.account_name} (${acc.account_id})`,
                group:          group.group_name,
                value:          JSON.stringify({ account_id: acc.account_id, account_name: acc.account_name, default_region: acc.default_region }),
                default_region: acc.default_region,
            });
        });
    });
}

function filterAccounts() {
    const q = document.getElementById("accountSearch").value.toLowerCase();
    const dropdown = document.getElementById("accountDropdown");
    const matches = (window._allAccounts || []).filter(a =>
        a.label.toLowerCase().includes(q) || a.group.toLowerCase().includes(q)
    );
    renderAccountDropdown(matches);
    dropdown.style.display = matches.length ? "block" : "none";
}

function showAccountDropdown() {
    const q = document.getElementById("accountSearch").value.toLowerCase();
    const all = window._allAccounts || [];
    const matches = q ? all.filter(a => a.label.toLowerCase().includes(q) || a.group.toLowerCase().includes(q)) : all;
    renderAccountDropdown(matches);
    document.getElementById("accountDropdown").style.display = matches.length ? "block" : "none";
}

function hideAccountDropdown() {
    setTimeout(() => { document.getElementById("accountDropdown").style.display = "none"; }, 150);
}

function renderAccountDropdown(items) {
    const dropdown = document.getElementById("accountDropdown");
    if (!items.length) {
        dropdown.innerHTML = `<div style="padding:12px 14px; font-size:13px; color:var(--text-secondary);">Sin resultados</div>`;
        return;
    }
    // Guardar items en variable global para evitar problemas de escapado en HTML
    window._dropdownItems = items;
    dropdown.innerHTML = items.map((a, i) => `
        <div onmousedown="selectAccountByIndex(${i})"
             style="padding:10px 14px; cursor:pointer; border-bottom:1px solid var(--border); transition:background .1s;"
             onmouseover="this.style.background='rgba(1,102,255,0.1)'" onmouseout="this.style.background=''">
            <div style="font-size:13px; font-weight:500; color:var(--text-primary);">${a.label}</div>
            <div style="font-size:11px; color:var(--text-secondary); margin-top:2px;">${a.group}</div>
        </div>`).join("");
}

function selectAccountByIndex(i) {
    const a = window._dropdownItems[i];
    if (!a) return;
    document.getElementById("accountSelect").value = a.value;
    document.getElementById("accountSearch").value = a.label;
    document.getElementById("accountDropdown").style.display = "none";
    const acc = JSON.parse(a.value);
    document.getElementById("region").value = acc.default_region;
}

function selectAccount(value, label) {
    document.getElementById("accountSelect").value = value;
    document.getElementById("accountSearch").value = label;
    document.getElementById("accountDropdown").style.display = "none";
    try {
        const acc = JSON.parse(value);
        document.getElementById("region").value = acc.default_region;
    } catch {}
}

function clearAccountSelection() {
    document.getElementById("accountSelect").value = "";
    document.getElementById("accountSearch").value = "";
    document.getElementById("accountSearch").placeholder = "Buscar cuenta por nombre o grupo...";
}

function onAccountSelect() {}

function _populateGroupSelect() {
    const select = document.getElementById("acc-group-select");
    select.innerHTML = `<option value="">— Selecciona un grupo —</option>`;
    _accountsData.forEach(g => {
        const opt = document.createElement("option");
        opt.value = g.group_id;
        opt.textContent = g.group_name;
        select.appendChild(opt);
    });
}

function openAddAccount() {
    _editingAccount = null;
    document.getElementById("account-form-title").textContent = "Añadir cuenta";
    document.getElementById("acc-group-id").value = "";
    document.getElementById("acc-group-name").value = "";
    document.getElementById("acc-group-name").style.display = "none";
    document.getElementById("acc-group-select").disabled = false;
    document.getElementById("acc-account-id").value = "";
    document.getElementById("acc-account-name").value = "";
    document.getElementById("acc-alias").value = "";
    document.getElementById("acc-region").value = "eu-west-1";
    document.getElementById("acc-account-id").disabled = false;
    document.querySelector("input[name='acc-color'][value='#0166ff']").checked = true;
    _populateGroupSelect();
    document.getElementById("account-modal").style.display = "flex";
}

function openAddAccountInGroup(groupId, groupName) {
    openAddAccount();
    const select = document.getElementById("acc-group-select");
    select.value = groupId;
    document.getElementById("acc-group-id").value = groupId;
    document.getElementById("acc-group-name").value = groupName;
}

function onGroupSelect() {
    const select = document.getElementById("acc-group-select");
    const group  = _accountsData.find(g => g.group_id === select.value);
    if (group) {
        document.getElementById("acc-group-id").value   = group.group_id;
        document.getElementById("acc-group-name").value = group.group_name;
        document.getElementById("acc-group-name").style.display = "none";
    }
}

function toggleNewGroup() {
    const input  = document.getElementById("acc-group-name");
    const select = document.getElementById("acc-group-select");
    const showing = input.style.display !== "none";
    if (showing) {
        input.style.display = "none";
        input.value = "";
        select.disabled = false;
    } else {
        input.style.display = "block";
        input.focus();
        select.value = "";
        select.disabled = true;
        document.getElementById("acc-group-id").value = "";
    }
}

function openEditAccount(groupId, accountId) {
    const group = _accountsData.find(g => g.group_id === groupId);
    const acc   = group?.accounts.find(a => a.account_id === accountId);
    if (!acc) return;
    _editingAccount = { group_id: groupId, account_id: accountId };
    document.getElementById("account-form-title").textContent = "Editar cuenta";
    document.getElementById("acc-group-id").value = groupId;
    document.getElementById("acc-group-name").value = group.group_name;
    document.getElementById("acc-account-id").value = accountId;
    document.getElementById("acc-account-name").value = acc.account_name;
    document.getElementById("acc-alias").value = acc.alias || "";
    document.getElementById("acc-region").value = acc.default_region;
    document.getElementById("acc-account-id").disabled = true;
    const colorInput = document.querySelector(`input[name='acc-color'][value='${acc.color || "#0166ff"}']`);
    if (colorInput) colorInput.checked = true;
    _populateGroupSelect();
    document.getElementById("account-modal").style.display = "flex";
}

function openEditGroup(groupId, groupName) {
    const newName = prompt("Nuevo nombre del grupo:", groupName);
    if (!newName || newName.trim() === groupName) return;
    const group = _accountsData.find(g => g.group_id === groupId);
    if (!group) return;
    // Actualizar todas las cuentas del grupo con el nuevo nombre
    Promise.all(group.accounts.map(acc =>
        fetch(`${API_URL}/accounts/${groupId}/${acc.account_id}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json", "Authorization": `Bearer ${getToken()}` },
            body: JSON.stringify({
                group_name:     newName.trim(),
                account_name:   acc.account_name,
                alias:          acc.alias || "",
                default_region: acc.default_region,
                color:          acc.color || "#0166ff",
            }),
        })
    )).then(() => loadAccounts()).catch(() => alert("Error al renombrar el grupo."));
}

async function deleteGroup(groupId, groupName) {
    const group = _accountsData.find(g => g.group_id === groupId);
    if (!group) return;
    const count = group.accounts.length;
    if (!confirm(`¿Eliminar el grupo "${groupName}" y sus ${count} cuenta${count !== 1 ? "s" : ""}? Esta acción no se puede deshacer.`)) return;
    try {
        await Promise.all(group.accounts.map(acc =>
            fetch(`${API_URL}/accounts/${groupId}/${acc.account_id}`, {
                method: "DELETE",
                headers: { "Authorization": `Bearer ${getToken()}` },
            })
        ));
        loadAccounts();
    } catch {
        alert("Error al eliminar el grupo.");
    }
}

function closeAccountModal() {
    document.getElementById("account-modal").style.display = "none";
    document.getElementById("account-form-error").style.display = "none";
}

async function saveAccount() {
    const groupId     = document.getElementById("acc-group-id").value.trim();
    const groupName   = document.getElementById("acc-group-name").value.trim();
    const accountId   = document.getElementById("acc-account-id").value.trim();
    const accountName = document.getElementById("acc-account-name").value.trim();
    const alias       = document.getElementById("acc-alias").value.trim();
    const region      = document.getElementById("acc-region").value;
    const colorInput  = document.querySelector("input[name='acc-color']:checked");
    const color       = colorInput ? colorInput.value : "#0166ff";
    const errorEl     = document.getElementById("account-form-error");

    errorEl.style.display = "none";

    if (!groupName || !accountId || !accountName) {
        errorEl.textContent = "Grupo, Account ID y Account Name son requeridos.";
        errorEl.style.display = "block";
        return;
    }
    if (!/^\d{12}$/.test(accountId)) {
        errorEl.textContent = "El Account ID debe ser un número de 12 dígitos.";
        errorEl.style.display = "block";
        return;
    }

    const btn = document.getElementById("account-save-btn");
    btn.disabled = true; btn.textContent = "Guardando...";

    try {
        let response;
        if (_editingAccount) {
            response = await fetch(`${API_URL}/accounts/${_editingAccount.group_id}/${_editingAccount.account_id}`, {
                method: "PUT",
                headers: { "Content-Type": "application/json", "Authorization": `Bearer ${getToken()}` },
                body: JSON.stringify({ group_name: groupName, account_name: accountName, alias, default_region: region, color }),
            });
        } else {
            response = await fetch(`${API_URL}/accounts`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "Authorization": `Bearer ${getToken()}` },
                body: JSON.stringify({ group_id: groupId || undefined, group_name: groupName, account_id: accountId, account_name: accountName, alias, default_region: region, color }),
            });
        }
        if (!response.ok) {
            const data = await response.json();
            throw new Error(data.error || "Error al guardar");
        }
        closeAccountModal();
        loadAccounts();
    } catch (err) {
        errorEl.textContent = err.message;
        errorEl.style.display = "block";
    } finally {
        btn.disabled = false; btn.textContent = "Guardar";
    }
}

async function deleteAccount(groupId, accountId, accountName) {
    if (!confirm(`¿Eliminar la cuenta "${accountName}" (${accountId})?`)) return;
    try {
        const response = await fetch(`${API_URL}/accounts/${groupId}/${accountId}`, {
            method: "DELETE",
            headers: { "Authorization": `Bearer ${getToken()}` },
        });
        if (!response.ok) throw new Error("Error al eliminar");
        loadAccounts();
    } catch (err) {
        alert(err.message);
    }
}

// ─── Analyzer ─────────────────────────────────────────────────────────────────

async function analyze() {
    const select   = document.getElementById("accountSelect");
    const region   = document.getElementById("region").value;
    const errorBox = document.getElementById("error-box");
    errorBox.style.display = "none";

    if (!isTokenValid()) { clearTokens(); showAuthScreen("login"); return; }

    if (!document.getElementById("accountSelect").value) {
        errorBox.textContent = "Selecciona una cuenta para analizar.";
        errorBox.style.display = "block";
        return;
    }

    const acc = JSON.parse(document.getElementById("accountSelect").value);
    setLoading(true);
    try {
        const response = await fetch(`${API_URL}/analyze`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": `Bearer ${getToken()}` },
            body: JSON.stringify({ account_id: acc.account_id, region, user_email: getUserEmail() }),
        });

        if (response.status === 401) { clearTokens(); showAuthScreen("login"); return; }
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Error desconocido");
        await pollStatus(data.analysis_id);
    } catch (error) {
        errorBox.textContent = error.message;
        errorBox.style.display = "block";
        setLoading(false);
    }
}

// ─── Cronómetro del análisis ─────────────────────────────────────────────────
// El timeout de la Lambda son 900s. Si se agota, el proceso muere sin poder
// escribir el estado de error, así que el status.json se queda en "processing"
// para siempre. Por eso el polling necesita su propio límite: sin él la pantalla
// giraría indefinidamente sin decir nada.
const ANALYSIS_TIMEOUT_SECONDS = 960;   // 900 de la Lambda + margen

let _analysisTimer = null;
let _analysisStart = null;
let _analysisStep  = "";

function formatDuration(seconds) {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return m > 0 ? `${m} min ${String(s).padStart(2, "0")} s` : `${s} s`;
}

function startAnalysisTimer(labelEl) {
    stopAnalysisTimer();
    _analysisStart = Date.now();
    _analysisStep  = "Iniciando análisis...";
    _analysisTimer = setInterval(() => {
        if (!labelEl) return;
        const secs = Math.floor((Date.now() - _analysisStart) / 1000);
        labelEl.textContent = `${_analysisStep}  ·  ${formatDuration(secs)}`;
    }, 1000);
}

function stopAnalysisTimer() {
    if (_analysisTimer) { clearInterval(_analysisTimer); _analysisTimer = null; }
}

function analysisElapsedSeconds() {
    return _analysisStart ? Math.floor((Date.now() - _analysisStart) / 1000) : 0;
}

async function pollStatus(analysisId) {
    const errorBox  = document.getElementById("error-box");
    const stepLabel = document.getElementById("step-label");

    startAnalysisTimer(stepLabel);

    while (true) {
        await sleep(5000);
        try {
            const response = await fetch(`${API_URL}/status/${analysisId}`, {
                headers: { "Authorization": `Bearer ${getToken()}` },
            });
            if (response.status === 401) {
                stopAnalysisTimer(); clearTokens(); showAuthScreen("login"); return;
            }
            const data = await response.json();

            // El backend manda started_at: así el cronómetro es exacto aunque
            // se recargue la página a mitad del análisis.
            if (data.started_at) {
                const t = Date.parse(data.started_at);
                if (!isNaN(t)) _analysisStart = t;
            }
            if (data.step) _analysisStep = data.step;

            if (data.status === "completed") {
                stopAnalysisTimer();
                showResults(data, analysisId);
                return;
            }
            if (data.status === "error") throw new Error(data.error || "Error durante el análisis");

            if (analysisElapsedSeconds() > ANALYSIS_TIMEOUT_SECONDS) {
                throw new Error(
                    `El análisis superó el tiempo máximo (${formatDuration(ANALYSIS_TIMEOUT_SECONDS)}) ` +
                    `y se quedó en "${_analysisStep}". Lo más probable es que la función agotara su ` +
                    `tiempo de ejecución. Revisa los logs de CloudWatch de infra-explorer-analyzer.`
                );
            }
        } catch (error) {
            stopAnalysisTimer();
            errorBox.textContent = error.message;
            errorBox.style.display = "block";
            setLoading(false);
            return;
        }
    }
}

// Avisa si algún extractor falló: el informe se generó con datos incompletos.
function renderExtractionWarnings(errors) {
    const prev = document.getElementById("extraction-warning");
    if (prev) prev.remove();
    if (!errors || !errors.length) return;
    const section = document.getElementById("results-section");
    if (!section) return;
    const items = errors.map(e =>
        `<li><strong>${_escHtml(e.service || "")}</strong>: ${_escHtml(e.error || "")}</li>`
    ).join("");
    section.insertAdjacentHTML("afterbegin", `
        <div id="extraction-warning" style="background:rgba(245,158,11,0.08); border:1px solid rgba(245,158,11,0.3); border-radius:12px; padding:16px 20px; margin-bottom:20px;">
            <p style="margin:0 0 8px; font-size:14px; font-weight:600; color:#fbbf24;">⚠️ Inventario incompleto — ${errors.length} servicio${errors.length === 1 ? "" : "s"} no se pudo extraer</p>
            <p style="margin:0 0 10px; font-size:13px; color:var(--text-secondary);">La documentación y el diagrama se generaron sin estos datos. Revisa los permisos del rol <code>${_escHtml(CFG.readerRoleName)}</code> en la cuenta del cliente antes de entregar el informe.</p>
            <ul style="margin:0; padding-left:20px; font-size:12px; color:var(--text-secondary); line-height:1.6;">${items}</ul>
        </div>`);
}

function showResults(data, analysisId) {
    document.getElementById("docContent").innerHTML = marked.parse(data.documentation);
    document.getElementById("sugContent").innerHTML = marked.parse(data.suggestions);
    renderExtractionWarnings(data.extraction_errors);
    renderChanges(data.changes);
    renderNetworkPreview(data.diagram);
    const downloadLinks = document.getElementById("downloadLinks");
    downloadLinks.innerHTML = "";
    const fileLabels = {
        [`infra_${data.region}.json`]:       "📄 JSON",
        [`documentation_${data.region}.md`]: "📄 Documentación (.md)",
        [`suggestions_${data.region}.md`]:   "💡 Sugerencias (.md)",
        [`diagram_${data.region}.drawio`]:   "🏗️ Diagrama draw.io",
    };
    for (const [filename, url] of Object.entries(data.downloads)) {
        const label = fileLabels[filename] || filename;
        const isPrimary = filename.endsWith(".drawio");
        downloadLinks.innerHTML += `<a href="${url}" target="_blank" class="download-btn ${isPrimary ? "primary" : ""}">${label}</a>`;
    }

    // Publicar en Notion sin tener que pasar por el Historial: el momento natural
    // para hacerlo es justo cuando acabas de ver el resultado.
    const s3Prefix = analysisId || `${data.account_id}_${data.region}`;
    if (data.account_id && s3Prefix) {
        downloadLinks.innerHTML +=
            `<button onclick="sendToNotion(event, '${s3Prefix}', '${data.account_id}')"
                     style="display:inline-flex; align-items:center; gap:6px; font-size:13px; font-weight:500;
                            background:rgba(99,102,241,0.12); border:1px solid rgba(99,102,241,0.3); color:#a5b4fc;
                            padding:9px 16px; border-radius:8px; cursor:pointer; transition:all .15s;"
                     onmouseover="this.style.background='rgba(99,102,241,0.22)'"
                     onmouseout="this.style.background='rgba(99,102,241,0.12)'">
                📝 Enviar a Notion
            </button>`;
    }
    document.getElementById("resultRegion").textContent = data.region;

    const durEl = document.getElementById("resultDuration");
    if (durEl) {
        const secs = data.duration_seconds;
        durEl.innerHTML = (secs || secs === 0)
            ? `&nbsp;·&nbsp;Duración: <span style="color:var(--text-primary);">${formatDuration(secs)}</span>`
            : "";
    }
    document.getElementById("form-section").style.display = "none";
    document.getElementById("results-section").style.display = "block";
    setLoading(false);
}

function renderNetworkPreview(diagram) {
    const card = document.getElementById("network-preview-card");
    const img  = document.getElementById("network-preview-img");
    if (!card || !img) return;
    const url = buildNetworkDiagramDataURL(diagram);
    if (url) { img.src = url; card.style.display = "block"; }
    else { card.style.display = "none"; }
}

function _roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
}

function _truncate(ctx, text, maxW) {
    text = String(text || "");
    if (ctx.measureText(text).width <= maxW) return text;
    while (text.length > 1 && ctx.measureText(text + "…").width > maxW) text = text.slice(0, -1);
    return text + "…";
}

// Devuelve un PNG (dataURL) con el resumen de red. Reutilizable para Notion.
function buildNetworkDiagramDataURL(diagram) {
    if (!diagram || !(diagram.vpcs || []).length) return null;
    const vpcs = diagram.vpcs;
    const cols = Math.min(vpcs.length, 2);
    const rows = Math.ceil(vpcs.length / cols);
    const cardW = 420, cardH = 150, gapX = 40, gapY = 90, padX = 40, headerH = 90, footerH = 44;
    const W = padX * 2 + cols * cardW + (cols - 1) * gapX;
    const H = headerH + rows * cardH + (rows - 1) * gapY + footerH;

    const scale = 2;
    const canvas = document.createElement("canvas");
    canvas.width = W * scale; canvas.height = H * scale;
    const ctx = canvas.getContext("2d");
    ctx.scale(scale, scale);
    ctx.textBaseline = "top"; ctx.textAlign = "left";

    ctx.fillStyle = "#0a0f1e"; ctx.fillRect(0, 0, W, H);

    ctx.fillStyle = "#f1f5f9"; ctx.font = "bold 22px system-ui";
    ctx.fillText(`Red — ${diagram.region || ""}`, padX, 24);
    const badges = [];
    if (diagram.igw) badges.push("🌐 Internet");
    if ((diagram.tgws || []).length) badges.push("🔀 Transit Gateway");
    if (diagram.vpn) badges.push("🔗 VPN");
    if (diagram.dx)  badges.push("⚡ Direct Connect");
    ctx.font = "13px system-ui"; ctx.fillStyle = "#94a3b8";
    ctx.fillText(badges.join("      "), padX, 58);

    const pos = {};
    vpcs.forEach((v, i) => {
        const c = i % cols, r = Math.floor(i / cols);
        const x = padX + c * (cardW + gapX);
        const y = headerH + r * (cardH + gapY);
        pos[v.id] = { x, y, cx: x + cardW / 2, cy: y + cardH / 2 };
    });

    const drawConn = (aId, bId, label, color) => {
        const a = pos[aId], b = pos[bId];
        if (!a || !b || a === b) return;
        ctx.beginPath(); ctx.moveTo(a.cx, a.cy); ctx.lineTo(b.cx, b.cy);
        ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.setLineDash([6, 4]); ctx.stroke(); ctx.setLineDash([]);
        const mx = (a.cx + b.cx) / 2, my = (a.cy + b.cy) / 2;
        ctx.fillStyle = "#0a0f1e"; ctx.fillRect(mx - 42, my - 10, 84, 20);
        ctx.fillStyle = color; ctx.font = "11px system-ui"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.fillText(label, mx, my); ctx.textAlign = "left"; ctx.textBaseline = "top";
    };
    (diagram.peerings || []).forEach(p => drawConn(p.a, p.b, "peering", "#34d399"));
    const byTgw = {};
    (diagram.tgw_links || []).forEach(l => { (byTgw[l.tgw] = byTgw[l.tgw] || []).push(l.vpc); });
    Object.values(byTgw).forEach(list => {
        for (let i = 0; i < list.length; i++)
            for (let j = i + 1; j < list.length; j++) drawConn(list[i], list[j], "TGW", "#60a5fa");
    });

    vpcs.forEach(v => {
        const p = pos[v.id];
        ctx.fillStyle = "#111827"; _roundRect(ctx, p.x, p.y, cardW, cardH, 12); ctx.fill();
        ctx.strokeStyle = "#1e2a45"; ctx.lineWidth = 1.5; _roundRect(ctx, p.x, p.y, cardW, cardH, 12); ctx.stroke();
        ctx.fillStyle = "#0166ff"; _roundRect(ctx, p.x, p.y, cardW, 4, 2); ctx.fill();

        ctx.fillStyle = "#f1f5f9"; ctx.font = "bold 16px system-ui"; ctx.textBaseline = "top";
        ctx.fillText(_truncate(ctx, v.name, cardW - 140), p.x + 18, p.y + 18);
        ctx.fillStyle = "#60a5fa"; ctx.font = "12px monospace";
        ctx.fillText(v.cidr || "", p.x + 18, p.y + 42);

        const chips = [["EC2", v.ec2], ["RDS", v.rds], ["ELB", v.elb], ["Subnets", v.subnets], ["NAT", v.nat]].filter(c => c[1] > 0);
        let chx = p.x + 18, chy = p.y + 74;
        ctx.font = "12px system-ui";
        if (!chips.length) {
            ctx.fillStyle = "#64748b"; ctx.fillText("sin recursos de cómputo", p.x + 18, p.y + 78);
        }
        chips.forEach(([lab, val]) => {
            const txt = `${lab} ${val}`;
            const w = ctx.measureText(txt).width + 20;
            if (chx + w > p.x + cardW - 18) { chx = p.x + 18; chy += 30; }
            ctx.fillStyle = "rgba(1,102,255,0.12)"; _roundRect(ctx, chx, chy, w, 22, 11); ctx.fill();
            ctx.fillStyle = "#93c5fd"; ctx.textBaseline = "middle";
            ctx.fillText(txt, chx + 10, chy + 11); ctx.textBaseline = "top";
            chx += w + 8;
        });
    });

    ctx.fillStyle = "#475569"; ctx.font = "11px system-ui";
    ctx.fillText("Generado por AWS Infra Explorer AI — Altostratus", padX, H - 28);

    return canvas.toDataURL("image/png");
}


function renderChanges(changes) {
    const el = document.getElementById("changesContent");
    if (!el) return;

    if (!changes || changes.is_first) {
        el.innerHTML = `<div style="text-align:center; padding:40px 24px;">
            <div style="font-size:38px; margin-bottom:10px;">🆕</div>
            <p style="font-size:15px; font-weight:600; color:var(--text-primary); margin:0 0 6px;">Primer análisis de esta cuenta</p>
            <p style="font-size:13px; color:var(--text-secondary); margin:0;">No hay un análisis anterior con el que comparar. El próximo mostrará los cambios.</p>
        </div>`;
        return;
    }

    if (!changes.has_changes) {
        el.innerHTML = `<div style="text-align:center; padding:40px 24px;">
            <div style="font-size:38px; margin-bottom:10px;">✅</div>
            <p style="font-size:15px; font-weight:600; color:var(--text-primary); margin:0 0 6px;">Sin cambios</p>
            <p style="font-size:13px; color:var(--text-secondary); margin:0;">La infraestructura es idéntica al análisis anterior.</p>
        </div>`;
        return;
    }

    const esc = s => String(s ?? "").replace(/[&<>"]/g, c => "&#" + c.charCodeAt(0) + ";");

    const row = (icon, c) => `
        <div style="padding:10px 0; border-bottom:1px solid var(--border);">
            <span style="font-size:13px;">${icon} <strong style="color:var(--text-primary);">${esc(c.name)}</strong>
            <span style="color:var(--text-secondary);"> · ${esc(c.category)}</span></span>
            ${(c.changes || []).map(f => `<div style="font-size:12px; color:var(--text-secondary); margin:4px 0 0 22px;">
                ${esc(f.field)}: <span style="color:#f472b6;">${esc(f.before)}</span> → <span style="color:#34d399;">${esc(f.after)}</span></div>`).join("")}
        </div>`;

    let html = `
        <div style="display:flex; gap:10px; margin-bottom:18px; flex-wrap:wrap;">
            <span style="background:rgba(52,211,153,.12); color:#34d399; padding:6px 12px; border-radius:8px; font-size:13px; font-weight:600;">🟢 ${changes.added.length} nuevos</span>
            <span style="background:rgba(244,114,182,.12); color:#f472b6; padding:6px 12px; border-radius:8px; font-size:13px; font-weight:600;">🔴 ${changes.removed.length} eliminados</span>
            <span style="background:rgba(251,191,36,.12); color:#fbbf24; padding:6px 12px; border-radius:8px; font-size:13px; font-weight:600;">🟡 ${changes.modified.length} modificados</span>
        </div>`;
    html += changes.added.map(c => row("🟢", c)).join("");
    html += changes.removed.map(c => row("🔴", c)).join("");
    html += changes.modified.map(c => row("🟡", c)).join("");

    el.innerHTML = html;
}

async function viewChanges(s3Prefix) {
    const modal   = document.getElementById("downloads-modal");
    const content = document.getElementById("downloads-modal-content");
    content.innerHTML = `<p style="color:var(--text-secondary); font-size:14px;">Cargando cambios...</p>`;
    modal.style.display = "flex";
    try {
        const res = await fetch(`${API_URL}/status/${s3Prefix}`, {
            headers: { "Authorization": `Bearer ${getToken()}` },
        });
        if (res.status === 401) { clearTokens(); showAuthScreen("login"); return; }
        const data = await res.json();
        const ch = data.changes;
        let body;
        if (!ch || ch.is_first) {
            body = `<p style="font-size:13px; color:var(--text-secondary);">🆕 Primer análisis de esta cuenta — no hay datos anteriores con los que comparar.</p>`;
        } else if (!ch.has_changes) {
            body = `<p style="font-size:13px; color:var(--text-secondary);">✅ Sin cambios respecto al análisis anterior.</p>`;
        } else {
            const esc = s => String(s ?? "").replace(/[&<>"]/g, c => "&#" + c.charCodeAt(0) + ";");
            const row = (icon, c) => `<div style="padding:9px 0; border-bottom:1px solid var(--border); font-size:13px;">
                ${icon} <strong style="color:var(--text-primary);">${esc(c.name)}</strong>
                <span style="color:var(--text-secondary);"> · ${esc(c.category)}</span>
                ${(c.changes || []).map(f => `<div style="font-size:12px; color:var(--text-secondary); margin:4px 0 0 22px;">${esc(f.field)}: <span style="color:#f472b6;">${esc(f.before)}</span> → <span style="color:#34d399;">${esc(f.after)}</span></div>`).join("")}
            </div>`;
            body = `<div style="display:flex; gap:10px; margin-bottom:16px; flex-wrap:wrap;">
                <span style="background:rgba(52,211,153,.12); color:#34d399; padding:6px 12px; border-radius:8px; font-size:13px; font-weight:600;">🟢 ${ch.added.length} nuevos</span>
                <span style="background:rgba(244,114,182,.12); color:#f472b6; padding:6px 12px; border-radius:8px; font-size:13px; font-weight:600;">🔴 ${ch.removed.length} eliminados</span>
                <span style="background:rgba(251,191,36,.12); color:#fbbf24; padding:6px 12px; border-radius:8px; font-size:13px; font-weight:600;">🟡 ${ch.modified.length} modificados</span>
            </div>`
            + ch.added.map(c => row("🟢", c)).join("")
            + ch.removed.map(c => row("🔴", c)).join("")
            + ch.modified.map(c => row("🟡", c)).join("");
        }
        content.innerHTML = `<h3 style="font-size:15px; font-weight:700; margin:0 0 16px;">🔄 Cambios — último análisis</h3>` + body;
    } catch {
        content.innerHTML = `<p style="color:#f472b6; font-size:14px;">No se pudieron cargar los cambios.</p>`;
    }
}

// ─── Conexiones (multicuenta) ───────────────────────────────────────────────

async function populateMultiGroups() {
    if (!_accountsData || !_accountsData.length) { await _fetchAccounts(); }
    const sel = document.getElementById("multi-group");
    if (!sel) return;
    const groups = _accountsData || [];
    sel.innerHTML = `<option value="">— Selecciona un cliente —</option>` +
        groups.map(g => `<option value="${g.group_id}">${g.group_name}</option>`).join("");
    // Se limpia la selección anterior: al volver a la pantalla, el contador y los
    // objetivos tienen que empezar de cero, no arrastrar los del cliente previo.
    sel.value      = "";
    _multiAccounts = [];
    _multiTargets  = [];
    renderMultiAccounts();
}

// La unidad de análisis es el objetivo = cuenta + región. Una misma cuenta puede
// aparecer varias veces con regiones distintas: en entornos grandes es habitual
// tener producción en una región y respaldo en otra, conectadas entre sí.
const AWS_REGIONS = [
    ["eu-south-2",     "España"],
    ["eu-west-1",      "Ireland"],
    ["eu-west-2",      "London"],
    ["eu-west-3",      "Paris"],
    ["eu-central-1",   "Frankfurt"],
    ["eu-north-1",     "Stockholm"],
    ["us-east-1",      "N. Virginia"],
    ["us-east-2",      "Ohio"],
    ["us-west-1",      "N. California"],
    ["us-west-2",      "Oregon"],
    ["sa-east-1",      "São Paulo"],
    ["ca-central-1",   "Canada"],
    ["ap-southeast-1", "Singapore"],
    ["ap-southeast-2", "Sydney"],
    ["ap-northeast-1", "Tokyo"],
    ["ap-south-1",     "Mumbai"],
    ["me-south-1",     "Bahrain"],
    ["af-south-1",     "Cape Town"],
];

let _multiAccounts = [];   // cuentas del cliente seleccionado
let _multiTargets  = [];   // [{account_id, region}] objetivos elegidos

function regionOptions(selected) {
    const lista = AWS_REGIONS.some(([c]) => c === selected) || !selected
        ? AWS_REGIONS
        : [[selected, "configurada en Cuentas"], ...AWS_REGIONS];
    return lista.map(([code, label]) =>
        `<option value="${code}" ${code === selected ? "selected" : ""}>${code} — ${label}</option>`
    ).join("");
}

function onMultiGroupChange() {
    const gid   = document.getElementById("multi-group").value;
    const group = (_accountsData || []).find(g => g.group_id === gid);
    _multiAccounts = group ? (group.accounts || []) : [];
    _multiTargets  = [];
    renderMultiAccounts();
}

function renderMultiAccounts() {
    const cont = document.getElementById("multi-accounts");
    if (!cont) return;

    if (!_multiAccounts.length) {
        cont.innerHTML = `<p style="font-size:13px; color:var(--text-secondary); margin:0;">Selecciona un cliente para ver sus cuentas.</p>`;
        updateMultiCounter();
        return;
    }

    const celdas = _multiAccounts.map(a => {
        const filas   = _multiTargets.filter(t => t.account_id === a.account_id);
        const marcada = filas.length > 0;

        // Las regiones van en horizontal y con ajuste de línea: apiladas una por
        // fila, un cliente con 9 cuentas convertía la pantalla en un scroll largo.
        const regiones = filas.map(t => `
            <span style="display:inline-flex; align-items:center; background:rgba(1,102,255,0.1); border:1px solid rgba(1,102,255,0.28); border-radius:6px; padding:0 2px 0 4px;">
                <select style="background:var(--bg-card); color:#60a5fa; border:none; font-size:11px; padding:3px 2px; cursor:pointer; outline:none; max-width:168px;"
                        onchange="changeMultiRegion('${a.account_id}','${t.region}',this)">
                    ${regionOptions(t.region)}
                </select>
                ${filas.length > 1 ? `<button type="button" title="Quitar esta región"
                    onclick="removeMultiTarget('${a.account_id}','${t.region}')"
                    style="background:none; border:none; color:#f472b6; cursor:pointer; padding:0 4px; font-size:11px; line-height:1;">✕</button>` : ""}
            </span>`).join("");

        const anadir = marcada ? `
            <button type="button" onclick="addMultiRegion('${a.account_id}')" title="Añadir otra región a esta cuenta"
                style="background:none; border:1px dashed var(--border); color:#60a5fa; border-radius:6px; cursor:pointer; padding:2px 9px; font-size:12px; line-height:1.5;">＋</button>` : "";

        return `<div style="padding:7px 11px; border:1px solid ${marcada ? "rgba(1,102,255,0.35)" : "var(--border)"}; border-radius:8px; background:${marcada ? "rgba(1,102,255,0.04)" : "transparent"};">
            <label style="display:flex; align-items:center; gap:9px; cursor:pointer;">
                <input type="checkbox" ${marcada ? "checked" : ""}
                       onchange="toggleMultiAccount('${a.account_id}', this.checked)">
                <span style="font-size:13px; color:var(--text-primary); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${a.account_name}</span>
                <span style="font-size:11px; color:var(--text-secondary); font-family:monospace; margin-left:auto;">${a.account_id}</span>
            </label>
            ${marcada ? `<div style="display:flex; flex-wrap:wrap; gap:5px; margin-top:6px; padding-left:22px;">${regiones}${anadir}</div>` : ""}
        </div>`;
    }).join("");

    cont.innerHTML = `<div style="display:grid; grid-template-columns:repeat(auto-fill,minmax(310px,1fr)); gap:8px;">${celdas}</div>`;
    updateMultiCounter();
}

function updateMultiCounter() {
    const el = document.getElementById("multi-counter");
    if (!el) return;
    const n        = _multiTargets.length;
    const regiones = new Set(_multiTargets.map(t => t.region)).size;
    el.textContent = n < 2
        ? `${n} objetivo${n === 1 ? "" : "s"} seleccionado${n === 1 ? "" : "s"} · hacen falta 2 como mínimo`
        : `${n} objetivos en ${regiones} ${regiones === 1 ? "región" : "regiones"}`;
    el.style.color = n < 2 ? "var(--text-secondary)" : "#34d399";
}

function toggleMultiAccount(accountId, checked) {
    if (checked) {
        const cuenta = _multiAccounts.find(a => a.account_id === accountId);
        _multiTargets.push({
            account_id: accountId,
            region:     cuenta?.default_region || AWS_REGIONS[0][0],
        });
    } else {
        _multiTargets = _multiTargets.filter(t => t.account_id !== accountId);
    }
    renderMultiAccounts();
}

function addMultiRegion(accountId) {
    const usadas = _multiTargets.filter(t => t.account_id === accountId).map(t => t.region);
    const libre  = AWS_REGIONS.map(([c]) => c).find(c => !usadas.includes(c));
    if (!libre) return;
    _multiTargets.push({ account_id: accountId, region: libre });
    renderMultiAccounts();
}

function removeMultiTarget(accountId, region) {
    _multiTargets = _multiTargets.filter(
        t => !(t.account_id === accountId && t.region === region)
    );
    renderMultiAccounts();
}

function changeMultiRegion(accountId, oldRegion, selectEl) {
    const nueva = selectEl.value;
    // Elegir una región que ya está puesta para esa cuenta dejaría dos filas
    // idénticas: se revierte en vez de crear un objetivo duplicado.
    const yaEsta = _multiTargets.some(
        t => t.account_id === accountId && t.region === nueva && t.region !== oldRegion
    );
    if (yaEsta) { renderMultiAccounts(); return; }

    const fila = _multiTargets.find(t => t.account_id === accountId && t.region === oldRegion);
    if (fila) fila.region = nueva;
    renderMultiAccounts();
}

async function analyzeMulti() {
    const errorBox = document.getElementById("multi-error-box");
    errorBox.style.display = "none";
    if (!isTokenValid()) { clearTokens(); showAuthScreen("login"); return; }

    if (_multiTargets.length < 2) {
        errorBox.textContent = "Selecciona al menos 2 objetivos. Pueden ser dos cuentas, "
            + "o la misma cuenta en dos regiones distintas.";
        errorBox.style.display = "block";
        return;
    }

    const targets = _multiTargets.map(t => ({ account_id: t.account_id, region: t.region }));

    setMultiLoading(true);
    try {
        const res = await fetch(`${API_URL}/analyze`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": `Bearer ${getToken()}` },
            body: JSON.stringify({
                // account_ids va por compatibilidad: el backend prioriza targets.
                account_ids: [...new Set(targets.map(t => t.account_id))],
                targets,
                region: targets[0].region,
                user_email: getUserEmail(),
            }),
        });
        if (res.status === 401) { clearTokens(); showAuthScreen("login"); return; }
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Error al lanzar el análisis");
        pollMultiStatus(data.analysis_id);
    } catch (err) {
        errorBox.textContent = err.message;
        errorBox.style.display = "block";
        setMultiLoading(false);
    }
}

async function pollMultiStatus(analysisId) {
    // El status.json no lleva su propio id, así que se guarda aquí para que los
    // botones de descarga y de Notion sepan a qué análisis apuntan.
    _multiId        = analysisId;
    const errorBox  = document.getElementById("multi-error-box");
    const stepLabel = document.getElementById("multi-step-label");

    // Mismo cronómetro que el Analizador: el paso y el tiempo transcurrido en
    // la misma etiqueta. Un análisis de varias cuentas es largo y sin reloj no
    // se sabe si avanza o se quedó colgado.
    startAnalysisTimer(stepLabel);

    while (true) {
        await sleep(5000);
        try {
            const res = await fetch(`${API_URL}/status/${analysisId}`, {
                headers: { "Authorization": `Bearer ${getToken()}` },
            });
            if (res.status === 401) {
                stopAnalysisTimer(); clearTokens(); showAuthScreen("login"); return;
            }
            const data = await res.json();

            // El backend manda started_at, así el reloj es exacto aunque se
            // recargue la página a mitad.
            if (data.started_at) {
                const t = Date.parse(data.started_at);
                if (!isNaN(t)) _analysisStart = t;
            }
            if (data.step) _analysisStep = data.step;

            if (data.status === "completed") {
                stopAnalysisTimer();
                renderMultiResults(data);
                return;
            }
            if (data.status === "error") throw new Error(data.error || "Error durante el análisis");

            if (analysisElapsedSeconds() > ANALYSIS_TIMEOUT_SECONDS) {
                throw new Error(
                    `El análisis superó el tiempo máximo (${formatDuration(ANALYSIS_TIMEOUT_SECONDS)}) ` +
                    `y se quedó en "${_analysisStep}". Las cuentas se extraen una detrás de otra, así que ` +
                    `con varias cuentas grandes puede agotarse el tiempo de la función. ` +
                    `Revisa los logs de CloudWatch de infra-explorer-analyzer.`
                );
            }
        } catch (err) {
            stopAnalysisTimer();
            errorBox.textContent = err.message;
            errorBox.style.display = "block";
            setMultiLoading(false);
            return;
        }
    }
}

function renderMultiResults(data) {
    // Puede haber varias regiones en un mismo análisis: se listan todas, porque
    // enseñar solo una daría a entender que todo se extrajo del mismo sitio.
    const regiones = data.regions && data.regions.length
        ? data.regions
        : [...new Set((data.accounts || []).map(a => a.region).filter(Boolean))];
    document.getElementById("multi-resultRegion").textContent =
        regiones.length ? regiones.join(" · ") : (data.region || "");

    const durEl = document.getElementById("multi-resultDuration");
    if (durEl) {
        durEl.textContent = Number.isFinite(data.duration_seconds)
            ? `  ·  ⏱ ${formatDuration(data.duration_seconds)}`
            : "";
    }

    // El resumen corto va antes que nada: responde "¿cómo se conectan?" sin que
    // haya que leerse el informe entero.
    const cajaResumen = document.getElementById("multi-resumen-box");
    if (data.resumen) {
        document.getElementById("multi-resumen").textContent = data.resumen;
        cajaResumen.style.display = "block";
    } else {
        cajaResumen.style.display = "none";
    }

    renderMultiActions(data);

    document.getElementById("multi-accounts-summary").innerHTML = (data.accounts || []).map(a => {
        const info = a.error
            ? `<span style="font-size:11px; color:#f472b6;">⚠️ ${a.error}</span>`
            : `<span style="font-size:11px; color:var(--text-secondary);">${a.summary?.vpcs ?? 0} VPC · ${a.summary?.transit_gateways ?? 0} TGW · ${a.summary?.vpc_peerings ?? 0} peering</span>`;
        // La región va visible por cuenta: un cliente puede tener unas en Irlanda
        // y otras en España, y eso cambia cómo se interpretan las conexiones.
        const reg = a.region
            ? `<span style="font-size:10px; background:rgba(1,102,255,0.12); color:#60a5fa; border:1px solid rgba(1,102,255,0.3); padding:1px 7px; border-radius:8px;">${a.region}</span>`
            : "";
        return `<div style="display:flex; flex-direction:column; gap:3px; padding:10px 14px; border:1px solid var(--border); border-radius:8px; border-left:3px solid ${a.color || "#0166ff"};">
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                <span style="font-size:13px; font-weight:600; color:var(--text-primary);">${a.account_name}</span>
                ${reg}
            </div>
            <span style="font-size:11px; color:var(--text-secondary); font-family:monospace;">${a.account_id}</span>
            ${info}
        </div>`;
    }).join("");

    const conns = data.connections || [];
    document.getElementById("multi-connections").innerHTML = !conns.length
        ? `<p style="font-size:13px; color:var(--text-secondary); margin:0;">No se detectaron conexiones directas (peering de VPC, Transit Gateway o peering de TGW) entre los objetivos seleccionados.</p>`
        : `<table style="width:100%; border-collapse:collapse; font-size:13px;">
            <thead><tr style="border-bottom:1px solid var(--border);">
                <th style="text-align:left; padding:8px 10px; color:var(--text-secondary); font-size:11px; text-transform:uppercase;">Tipo</th>
                <th style="text-align:left; padding:8px 10px; color:var(--text-secondary); font-size:11px; text-transform:uppercase;">Entre</th>
                <th style="text-align:left; padding:8px 10px; color:var(--text-secondary); font-size:11px; text-transform:uppercase;">Detalle</th>
            </tr></thead>
            <tbody>${conns.map(c => {
                const marcas = [];
                if (c.cross_region) marcas.push(`<span style="font-size:10px; background:rgba(245,158,11,0.12); color:#fbbf24; border:1px solid rgba(245,158,11,0.3); padding:1px 7px; border-radius:8px;">entre regiones</span>`);
                if (c.same_account) marcas.push(`<span style="font-size:10px; background:rgba(139,92,246,0.12); color:#a78bfa; border:1px solid rgba(139,92,246,0.3); padding:1px 7px; border-radius:8px;">misma cuenta</span>`);
                return `<tr style="border-bottom:1px solid var(--border);">
                <td style="padding:8px 10px; vertical-align:top;"><span style="font-size:11px; background:rgba(1,102,255,0.12); color:#60a5fa; border:1px solid rgba(1,102,255,0.3); padding:2px 8px; border-radius:10px; white-space:nowrap;">${c.type}</span></td>
                <td style="padding:8px 10px; color:var(--text-primary);">
                    <div>${c.from_name} ↔ ${c.to_name}</div>
                    ${marcas.length ? `<div style="display:flex; gap:6px; margin-top:4px; flex-wrap:wrap;">${marcas.join("")}</div>` : ""}
                </td>
                <td style="padding:8px 10px; color:var(--text-secondary); font-family:monospace; font-size:12px; vertical-align:top;">${c.detail}</td>
            </tr>`; }).join("")}</tbody>
        </table>`;

    document.getElementById("multi-narrative").innerHTML = data.narrative ? marked.parse(data.narrative) : "";

    document.getElementById("multi-form-section").style.display = "none";
    document.getElementById("multi-results-section").style.display = "block";
    setMultiLoading(false);
}

let _multiId = null;

function renderMultiActions(data) {
    const cont = document.getElementById("multi-actions");
    if (!cont) return;

    const btn = `font-size:12px; font-weight:600; padding:7px 14px; border-radius:7px; cursor:pointer;
                 background:rgba(1,102,255,0.12); border:1px solid rgba(1,102,255,0.3); color:#60a5fa;`;
    const hayFicheros = data.downloads && Object.keys(data.downloads).length;

    cont.innerHTML = `
        ${hayFicheros ? `
            <button style="${btn}" onclick="downloadMulti('conexiones.md')">⬇ Informe (.md)</button>
            <button style="${btn}" onclick="downloadMulti('conexiones.json')">⬇ Datos (.json)</button>` : ""}
        <button style="${btn}" onclick="sendMultiToNotion(event)">📓 Enviar a Notion</button>
        ${hayFicheros ? "" : `<span style="font-size:11px; color:var(--text-secondary);">El informe descargable no se pudo guardar.</span>`}`;
}

// Única vía de descarga. Pide la URL firmada como JSON (con el token en la
// cabecera) y solo abre pestaña con la URL de S3 que devuelve el backend.
// Nunca se abre una ruta del API en una pestaña: el navegador no manda ahí la
// cabecera Authorization y el API responde {"message":"Unauthorized"}.
async function fetchDownloadUrl(s3Prefix, filename) {
    const res = await fetch(
        `${API_URL}/download/${encodeURIComponent(s3Prefix)}/${encodeURIComponent(filename)}?mode=json`,
        { headers: { "Authorization": `Bearer ${getToken()}` } }
    );
    if (res.status === 401) { clearTokens(); showAuthScreen("login"); return null; }
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.url) return data.url;

    // Respaldo: la URL firmada que quedó guardada en el status del análisis
    const st  = await fetch(`${API_URL}/status/${encodeURIComponent(s3Prefix)}`, {
        headers: { "Authorization": `Bearer ${getToken()}` },
    });
    const sd  = await st.json().catch(() => ({}));
    const alt = sd.downloads?.[filename];
    if (alt) return alt;

    throw new Error(data.error || "El archivo no está disponible.");
}

async function downloadMulti(filename) {
    if (!_multiId) return;
    try {
        const url = await fetchDownloadUrl(_multiId, filename);
        if (url) window.open(url, "_blank", "noopener");
    } catch (err) {
        alert(err.message);
    }
}

async function sendMultiToNotion(ev) {
    if (!_multiId) return;
    const btn      = ev.target.closest("button");
    const original = btn.innerHTML;
    btn.disabled   = true;
    btn.innerHTML  = "⏳ Enviando...";
    try {
        // Sin notion_page_id en el cuerpo: el backend lo manda a la página
        // interna del CMC, no a la del cliente.
        const res  = await fetch(`${API_URL}/notion/${_multiId}`, {
            method:  "POST",
            headers: { "Content-Type": "application/json", "Authorization": `Bearer ${getToken()}` },
            body:    JSON.stringify({}),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Error desconocido");

        btn.style.background  = "rgba(16,185,129,0.12)";
        btn.style.borderColor = "rgba(16,185,129,0.3)";
        btn.style.color       = "#34d399";
        btn.disabled          = false;
        if (data.url) {
            btn.innerHTML = "✅ Enviado · Abrir ↗";
            btn.onclick   = (e) => { e.stopPropagation(); window.open(data.url, "_blank", "noopener"); };
        } else {
            btn.innerHTML = "✅ Enviado";
        }
    } catch (err) {
        btn.disabled  = false;
        btn.innerHTML = original;
        alert(`Error al enviar a Notion: ${err.message}`);
    }
}

function resetMultiForm() {
    document.getElementById("multi-form-section").style.display = "block";
    document.getElementById("multi-results-section").style.display = "none";
    document.getElementById("multi-error-box").style.display = "none";
}

function setMultiLoading(loading) {
    document.getElementById("multi-btnText").style.display    = loading ? "none" : "flex";
    document.getElementById("multi-btnLoading").style.display = loading ? "flex" : "none";
    document.getElementById("multi-submitBtn").disabled = loading;
}

// ─── History ──────────────────────────────────────────────────────────────────

async function loadHistory() {
    const container = document.getElementById("history-container");
    container.innerHTML = `<p style="color:var(--text-secondary); font-size:14px;">Cargando historial...</p>`;
    try {
        const response = await fetch(`${API_URL}/history`, {
            headers: { "Authorization": `Bearer ${getToken()}` },
        });
        if (response.status === 401) { clearTokens(); showAuthScreen("login"); return; }
        const data = await response.json();
        renderHistory(data.groups || []);
    } catch (err) {
        container.innerHTML = `<p style="color:#f472b6; font-size:14px;">Error al cargar el historial.</p>`;
    }
}

function renderHistory(groups) {
    const container = document.getElementById("history-container");

    if (!groups || groups.length === 0) {
        container.innerHTML = `
            <div style="text-align:center; padding:48px 24px;">
                <div style="font-size:40px; margin-bottom:12px;">📭</div>
                <p style="font-size:15px; font-weight:600; color:var(--text-primary); margin:0 0 6px;">Sin análisis registrados</p>
                <p style="font-size:13px; color:var(--text-secondary); margin:0;">Los análisis completados aparecerán aquí automáticamente.</p>
            </div>`;
        return;
    }

    // Agrupar por group_name
    const byGroup = {};
    groups.forEach(g => {
        const key = g.group_name || g.account_id;
        if (!byGroup[key]) byGroup[key] = { group_name: key, color: g.color, items: [] };
        byGroup[key].items.push(g);
    });

    // Ordenar grupos por timestamp más reciente
    const sortedGroups = Object.values(byGroup).sort((a, b) => {
        const aLatest = a.items[0]?.analyses[0]?.timestamp || "";
        const bLatest = b.items[0]?.analyses[0]?.timestamp || "";
        return bLatest.localeCompare(aLatest);
    });

    // Obtener regiones únicas para el filtro
    const allRegions = [...new Set(groups.map(g => g.region))].sort();

    container.innerHTML = `
        <!-- Barra de filtros -->
        <div style="display:flex; gap:10px; margin-bottom:20px; flex-wrap:wrap;">
            <div style="position:relative; flex:1; min-width:200px;">
                <input id="hist-search" type="text" placeholder="Buscar por cuenta, grupo o Account ID..."
                       oninput="filterHistory()"
                       style="width:100%; background:#060d1a; border:1px solid var(--border); border-radius:8px;
                              padding:9px 14px 9px 36px; color:var(--text-primary); font-size:13px; outline:none;
                              transition:border-color .2s; box-sizing:border-box;"
                       onfocus="this.style.borderColor='var(--accent-blue)'"
                       onblur="this.style.borderColor='var(--border)'">
                <span style="position:absolute; left:12px; top:50%; transform:translateY(-50%); color:var(--text-secondary); font-size:13px; pointer-events:none;">🔍</span>
            </div>
            <select id="hist-region" onchange="filterHistory()"
                    style="background:#060d1a; border:1px solid var(--border); border-radius:8px;
                           padding:9px 14px; color:var(--text-primary); font-size:13px; outline:none; cursor:pointer;">
                <option value="">Todas las regiones</option>
                ${allRegions.map(r => `<option value="${r}">${r}</option>`).join("")}
            </select>
        </div>

        <!-- Contador -->
        <div id="hist-counter" style="font-size:12px; color:var(--text-secondary); margin-bottom:16px;"></div>

        <!-- Grupos -->
        <div id="hist-groups"></div>`;

    // Guardar datos para el filtro
    window._historyGroups = sortedGroups;
    filterHistory();
}

function filterHistory() {
    const q       = (document.getElementById("hist-search")?.value || "").toLowerCase();
    const region  = document.getElementById("hist-region")?.value || "";
    const groups  = window._historyGroups || [];
    const counter = document.getElementById("hist-counter");
    const container = document.getElementById("hist-groups");

    let totalAccounts = 0;

    const html = groups.map(group => {
        // Filtrar cuentas dentro del grupo
        const filtered = group.items.filter(g => {
            const matchText = !q ||
                g.account_name.toLowerCase().includes(q) ||
                g.group_name.toLowerCase().includes(q) ||
                g.account_id.includes(q);
            const matchRegion = !region || g.region === region;
            return matchText && matchRegion;
        });

        if (!filtered.length) return "";
        totalAccounts += filtered.length;

        const color      = group.color || "#0166ff";
        const colorAlpha = color + "18";
        const colorBorder= color + "44";
        const groupKey   = `hg-${group.group_name.replace(/\s+/g, "_")}`;
        const latestTs   = filtered[0]?.analyses[0]?.timestamp || "";
        const latestDate = latestTs ? _timeAgo(latestTs) : "—";

        const accountCards = filtered.map(g => {
            const latest   = g.analyses[0];
            const date     = new Date(latest.timestamp).toLocaleString("es-ES", { dateStyle: "medium", timeStyle: "short" });
            const age      = (Date.now() - new Date(latest.timestamp).getTime()) / (1000 * 60 * 60 * 24);
            const expired  = age > 30;
            const daysLeft = Math.max(0, Math.ceil(30 - age));
            const accKey   = `ha-${g.account_id}_${g.region}`;

            const dlBtns = expired
                ? `<span style="font-size:12px; color:var(--text-secondary); background:rgba(255,255,255,0.04);
                                border:1px solid var(--border); padding:5px 12px; border-radius:6px;">⏱️ Archivos expirados</span>`
                : `<div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
                    ${[
                        { key: "json",    icon: "📊", label: "JSON"        },
                        { key: "docs",    icon: "📄", label: "Docs"        },
                        { key: "suggest", icon: "💡", label: "Sugerencias" },
                        { key: "drawio",  icon: "🏗️", label: "Diagrama"    },
                    ].map(f => `
                    <a onclick="downloadFile('${g.s3_prefix}', '${g.region}', '${f.key}')"
                       style="display:inline-flex; align-items:center; gap:4px; font-size:12px; font-weight:500;
                              background:rgba(255,255,255,0.04); border:1px solid var(--border); color:var(--text-primary);
                              padding:5px 11px; border-radius:6px; cursor:pointer; text-decoration:none; transition:all .15s;"
                       onmouseover="this.style.background='rgba(1,102,255,0.12)'; this.style.borderColor='${color}66';"
                       onmouseout="this.style.background='rgba(255,255,255,0.04)'; this.style.borderColor='var(--border)';">
                        ${f.icon} ${f.label}
                    </a>`).join("")}
                    <span style="font-size:11px; color:var(--text-secondary); margin-left:2px;">⏳ ${daysLeft}d</span>
                    <button onclick="viewChanges('${g.s3_prefix}')"
                            style="display:inline-flex; align-items:center; gap:4px; font-size:12px; font-weight:500;
                                   background:rgba(251,191,36,0.12); border:1px solid rgba(251,191,36,0.3); color:#fbbf24;
                                   padding:5px 11px; border-radius:6px; cursor:pointer; transition:all .15s;"
                            onmouseover="this.style.background='rgba(251,191,36,0.22)'"
                            onmouseout="this.style.background='rgba(251,191,36,0.12)'">
                        🔄 Cambios
                    </button>
                    <button onclick="sendToNotion(event, '${g.s3_prefix}', '${g.account_id}')"
                            style="display:inline-flex; align-items:center; gap:4px; font-size:12px; font-weight:500;
                                   background:rgba(99,102,241,0.12); border:1px solid rgba(99,102,241,0.3); color:#a5b4fc;
                                   padding:5px 11px; border-radius:6px; cursor:pointer; transition:all .15s;"
                            onmouseover="this.style.background='rgba(99,102,241,0.22)'"
                            onmouseout="this.style.background='rgba(99,102,241,0.12)'">
                        📝 Notion
                    </button>
                   </div>`;

            const prevAnalyses = g.analyses.slice(1);
            const prevSection  = prevAnalyses.length > 0 ? `
                <div style="margin-top:12px; padding-top:12px; border-top:1px solid var(--border);">
                    <button onclick="toggleHistoryCard('${accKey}')" id="btn-${accKey}"
                            style="background:none; border:none; color:var(--text-secondary); font-size:12px;
                                   cursor:pointer; display:flex; align-items:center; gap:5px; padding:0;"
                            onmouseover="this.style.color='var(--text-primary)'"
                            onmouseout="this.style.color='var(--text-secondary)'">
                        <span id="arrow-${accKey}" style="font-size:10px; transition:transform .2s; display:inline-block;">▶</span>
                        ${prevAnalyses.length} análisis anterior${prevAnalyses.length > 1 ? "es" : ""}
                    </button>
                    <div id="prev-${accKey}" style="display:none; flex-direction:column; gap:6px; margin-top:8px;">
                        ${prevAnalyses.map(a => {
                            const d    = new Date(a.timestamp).toLocaleString("es-ES", { dateStyle: "medium", timeStyle: "short" });
                            const aAge = (Date.now() - new Date(a.timestamp).getTime()) / (1000 * 60 * 60 * 24);
                            return `
                            <div style="display:flex; align-items:center; justify-content:space-between;
                                        padding:7px 12px; background:rgba(255,255,255,0.02);
                                        border-radius:7px; border:1px solid var(--border);">
                                <div style="display:flex; align-items:center; gap:10px;">
                                    <span style="font-size:12px; color:var(--text-secondary);">📅 ${d}</span>
                                    <span style="font-size:12px; color:var(--text-secondary);">·</span>
                                    <span style="font-size:12px; color:var(--text-secondary);">👤 ${a.user_email || "—"}</span>
                                </div>
                                ${aAge > 30
                                    ? `<span style="font-size:11px; color:var(--text-secondary);">Expirado</span>`
                                    : `<button onclick="redownload('${g.s3_prefix}', '${g.region}')"
                                              style="font-size:11px; background:rgba(1,102,255,0.1); border:1px solid rgba(1,102,255,0.3);
                                                     color:#60a5fa; padding:3px 10px; border-radius:6px; cursor:pointer;">
                                           Ver archivos
                                       </button>`}
                            </div>`;
                        }).join("")}
                    </div>
                </div>` : "";

            return `
            <div style="background:#0a0f1e; border:1px solid var(--border); border-radius:10px; padding:14px 16px; margin-bottom:10px;">
                <div style="display:flex; align-items:flex-start; justify-content:space-between; gap:12px; margin-bottom:10px;">
                    <div>
                        <div style="display:flex; align-items:center; gap:8px; margin-bottom:3px;">
                            <span style="font-size:14px; font-weight:600; color:var(--text-primary);">${g.account_name}</span>
                            <span style="font-size:11px; background:${color}22; color:${color}; border:1px solid ${color}44;
                                         padding:1px 8px; border-radius:10px; font-weight:500;">${g.region}</span>
                        </div>
                        <div style="display:flex; align-items:center; gap:8px;">
                            <span style="font-size:11px; font-family:monospace; color:var(--text-secondary);">${g.account_id}</span>
                            <span style="font-size:11px; color:var(--text-secondary);">·</span>
                            <span style="font-size:12px; color:var(--text-secondary);">📅 ${date}</span>
                            <span style="font-size:11px; color:var(--text-secondary);">·</span>
                            <span style="font-size:12px; color:var(--text-secondary);">👤 ${latest.user_email || "—"}</span>
                        </div>
                    </div>
                    <span style="font-size:11px; color:var(--text-secondary); white-space:nowrap; flex-shrink:0;
                                 background:rgba(255,255,255,0.04); border:1px solid var(--border);
                                 padding:2px 8px; border-radius:10px;">
                        ${g.analyses.length} análisis
                    </span>
                </div>
                ${dlBtns}
                ${prevSection}
            </div>`;
        }).join("");

        return `
        <div style="margin-bottom:12px; border:1px solid ${colorBorder}; border-radius:12px; overflow:hidden;">

            <!-- Cabecera del grupo — clickable -->
            <div onclick="toggleHistGroup('${groupKey}')"
                 style="display:flex; align-items:center; gap:10px; padding:14px 18px;
                        background:${colorAlpha}; border-left:4px solid ${color};
                        cursor:pointer; user-select:none;">
                <span id="garrow-${groupKey}" style="font-size:11px; color:${color}; transition:transform .2s; display:inline-block;">▶</span>
                <span style="font-size:15px; font-weight:700; color:var(--text-primary); flex:1;">${group.group_name}</span>
                <span style="font-size:12px; color:var(--text-secondary);">${filtered.length} cuenta${filtered.length !== 1 ? "s" : ""}</span>
                <span style="font-size:11px; color:var(--text-secondary);">·</span>
                <span style="font-size:12px; color:var(--text-secondary);">Último: ${latestDate}</span>
            </div>

            <!-- Cuentas del grupo — cerrado por defecto -->
            <div id="${groupKey}" style="display:none; padding:12px 14px;">
                ${accountCards}
            </div>
        </div>`;
    }).join("");

    const visible = html.replace(/<div style="margin-bottom:12px[^"]*"[^>]*>\s*<\/div>/g, "").trim();
    container.innerHTML = html || `
        <div style="text-align:center; padding:32px;">
            <p style="font-size:14px; color:var(--text-secondary);">Sin resultados para los filtros aplicados.</p>
        </div>`;

    const total = groups.reduce((s, g) => s + g.items.length, 0);
    if (counter) counter.textContent = `${totalAccounts} cuenta${totalAccounts !== 1 ? "s" : ""} · ${total} análisis en total`;
}

function toggleHistGroup(groupKey) {
    const panel = document.getElementById(groupKey);
    const arrow = document.getElementById(`garrow-${groupKey}`);
    const open  = panel.style.display !== "none";
    panel.style.display   = open ? "none" : "block";
    arrow.style.transform = open ? "" : "rotate(90deg)";
}

function toggleHistoryCard(accKey) {
    const panel = document.getElementById(`prev-${accKey}`);
    const arrow = document.getElementById(`arrow-${accKey}`);
    const open  = panel.style.display !== "none";
    panel.style.display   = open ? "none" : "flex";
    arrow.style.transform = open ? "" : "rotate(90deg)";
}

function _timeAgo(isoString) {
    const diff = Date.now() - new Date(isoString).getTime();
    const mins  = Math.floor(diff / 60000);
    const hours = Math.floor(diff / 3600000);
    const days  = Math.floor(diff / 86400000);
    if (mins  < 60)  return `hace ${mins}m`;
    if (hours < 24)  return `hace ${hours}h`;
    if (days  < 30)  return `hace ${days}d`;
    return new Date(isoString).toLocaleDateString("es-ES");
}


function toggleHistoryCard(groupKey) {
    const panel = document.getElementById(`prev-${groupKey}`);
    const arrow = document.getElementById(`arrow-${groupKey}`);
    const btn   = document.getElementById(`btn-${groupKey}`);
    const open  = panel.style.display !== "none";
    panel.style.display  = open ? "none" : "flex";
    arrow.style.transform = open ? "" : "rotate(90deg)";
}

async function downloadFile(s3Prefix, region, fileKey) {
    const keyMap = {
        json:    `infra_${region}.json`,
        docs:    `documentation_${region}.md`,
        suggest: `suggestions_${region}.md`,
        drawio:  `diagram_${region}.drawio`,
    };
    const filename = keyMap[fileKey];
    if (!filename) return;
    try {
        const url = await fetchDownloadUrl(s3Prefix, filename);
        if (url) window.open(url, "_blank", "noopener");
    } catch (err) {
        alert(err.message);
    }
}


async function redownload(analysisId, region) {
    const modal   = document.getElementById("downloads-modal");
    const content = document.getElementById("downloads-modal-content");
    content.innerHTML = `<p style="color:var(--text-secondary); font-size:14px;">Cargando archivos...</p>`;
    modal.style.display = "flex";

    try {
        const response = await fetch(`${API_URL}/status/${analysisId}`, {
            headers: { "Authorization": `Bearer ${getToken()}` },
        });
        const data = await response.json();
        if (data.status !== "completed" || !data.downloads) {
            content.innerHTML = `<p style="color:#f472b6; font-size:14px;">Los archivos de este análisis ya no están disponibles.</p>`;
            return;
        }

        const fileLabels = {
            [`infra_${region}.json`]:       { label: "Inventario JSON",        icon: "📊" },
            [`documentation_${region}.md`]: { label: "Documentación técnica",  icon: "📄" },
            [`suggestions_${region}.md`]:   { label: "Sugerencias Well-Arch.", icon: "💡" },
            [`diagram_${region}.drawio`]:   { label: "Diagrama draw.io",       icon: "🏗️" },
        };

        const items = Object.entries(data.downloads).map(([filename, url]) => {
            const meta = fileLabels[filename] || { label: filename, icon: "📁" };
            return { filename, url, ...meta };
        });

        content.innerHTML = `
            <div style="display:flex; flex-direction:column; gap:10px;">
                ${items.map(f => `
                <div style="display:flex; align-items:center; justify-content:space-between; padding:12px 16px; background:#060d1a; border:1px solid var(--border); border-radius:8px;">
                    <div style="display:flex; align-items:center; gap:10px;">
                        <span style="font-size:20px;">${f.icon}</span>
                        <span style="font-size:13px; font-weight:500; color:var(--text-primary);">${f.label}</span>
                    </div>
                    <a href="${f.url}" target="_blank" style="font-size:12px; background:rgba(1,102,255,0.15); border:1px solid rgba(1,102,255,0.3); color:#60a5fa; padding:6px 14px; border-radius:6px; text-decoration:none; white-space:nowrap;">⬇ Descargar</a>
                </div>`).join("")}
            </div>
            <div style="margin-top:16px; padding-top:16px; border-top:1px solid var(--border); display:flex; justify-content:flex-end;">
                <button onclick="downloadAll(${JSON.stringify(items.map(f => f.url))})" style="background:rgba(1,102,255,0.2); border:1px solid rgba(1,102,255,0.4); color:#60a5fa; padding:8px 18px; border-radius:8px; font-size:13px; font-weight:600; cursor:pointer;">⬇ Descargar todos</button>
            </div>`;
    } catch (err) {
        content.innerHTML = `<p style="color:#f472b6; font-size:14px;">Error al obtener los archivos.</p>`;
    }
}

function downloadAll(urls) { urls.forEach(url => window.open(url, "_blank")); }

function closeDownloadsModal() {
    document.getElementById("downloads-modal").style.display = "none";
}

// ─── Service Profile ──────────────────────────────────────────────────────────

let _profileGroupId = null;

async function openProfile(groupId, groupName) {
    _profileGroupId = groupId;
    document.getElementById("profile-modal-title").textContent = groupName;
    document.getElementById("profile-view").style.display = "block";
    document.getElementById("profile-edit").style.display = "none";
    document.getElementById("profile-modal").style.display = "flex";
    document.getElementById("profile-loading").style.display = "block";
    document.getElementById("profile-view-content").style.display = "none";

    try {
        const res  = await fetch(`${API_URL}/profiles/${groupId}`, {
            headers: { "Authorization": `Bearer ${getToken()}` },
        });
        const data = await res.json();
        const profile = data.profile || {};
        _profilesCache[groupId] = profile;
        _renderProfileView(profile);
    } catch {
        document.getElementById("profile-loading").textContent = "Error al cargar el perfil.";
    }
}

function _renderProfileView(p) {
    document.getElementById("pv-notion").textContent = p.notion_page_id
        ? "✅ Configurado"
        : "⚠️ No configurado";

    document.getElementById("profile-loading").style.display = "none";
    document.getElementById("profile-view-content").style.display = "block";

    const cmcColors = { esencial: "#6B7280", avanzado: "#0166ff", gestionado: "#10b981" };
    const cmcLabels = { esencial: "Esencial", avanzado: "Avanzado", gestionado: "Gestionado" };
    const level = p.cmc_level || "";
    const color = cmcColors[level] || "#6B7280";

    document.getElementById("pv-cmc").innerHTML = level
        ? `<span style="background:${color}22; color:${color}; border:1px solid ${color}44; padding:3px 12px; border-radius:20px; font-size:13px; font-weight:600;">${cmcLabels[level]}</span>`
        : `<span style="color:var(--text-secondary); font-size:13px;">No definido</span>`;

    document.getElementById("pv-identity").textContent = p.identity || "—";
    document.getElementById("pv-cicd").textContent     = (p.cicd || []).join(", ") || "—";
    document.getElementById("pv-iac").textContent      = p.iac || "—";
    document.getElementById("pv-monitoring").textContent = p.monitoring ? "Telefónica" : "—";

    const runbook = p.runbook || "";
    document.getElementById("pv-runbook").innerHTML = runbook
        ? marked.parse(runbook)
        : `<p style="color:var(--text-secondary); font-size:13px;">Sin runbook definido.</p>`;

    document.getElementById("profile-modal")._data = p;
}

function openProfileEdit() {
    const p = document.getElementById("profile-modal")._data || {};
    document.getElementById("profile-view").style.display = "none";
    document.getElementById("profile-edit").style.display = "block";

    document.querySelectorAll("input[name='pe-cmc']").forEach(r => r.checked = r.value === (p.cmc_level || ""));
    document.getElementById("pe-identity").value = p.identity || "";
    document.getElementById("pe-iac").value       = p.iac || "";

    document.querySelectorAll("input[name='pe-cicd']").forEach(cb => {
        cb.checked = (p.cicd || []).includes(cb.value);
    });

    document.getElementById("pe-monitoring").checked = !!p.monitoring;
    document.getElementById("pe-runbook").value = p.runbook || "";
    document.getElementById("pe-notion-page-id").value = p.notion_page_id || "";

}

function closeProfileEdit() {
    document.getElementById("profile-view").style.display = "block";
    document.getElementById("profile-edit").style.display = "none";
}

async function saveProfile() {
    const cmc_level      = document.querySelector("input[name='pe-cmc']:checked")?.value || "";
    const identity       = document.getElementById("pe-identity").value;
    const iac            = document.getElementById("pe-iac").value;
    const cicd           = [...document.querySelectorAll("input[name='pe-cicd']:checked")].map(c => c.value);
    const monitoring     = document.getElementById("pe-monitoring").checked;
    const runbook        = document.getElementById("pe-runbook").value;
    const notion_page_id = document.getElementById("pe-notion-page-id").value.trim();

    const btn = document.getElementById("profile-save-btn");
    btn.disabled = true; btn.textContent = "Guardando...";

    try {
        const res = await fetch(`${API_URL}/profiles/${_profileGroupId}`, {
            method:  "PUT",
            headers: { "Content-Type": "application/json", "Authorization": `Bearer ${getToken()}` },
            body:    JSON.stringify({ cmc_level, identity, iac, cicd, monitoring, runbook, notion_page_id }),
        });
        if (!res.ok) throw new Error("Error al guardar");
        const p = { cmc_level, identity, iac, cicd, monitoring, runbook, notion_page_id };
        _profilesCache[_profileGroupId] = p;
        document.getElementById("profile-modal")._data = p;
        _renderProfileView(p);
        closeProfileEdit();
        renderAccounts(_accountsData);
    } catch {
        alert("Error al guardar el perfil.");
    } finally {
        btn.disabled = false; btn.textContent = "Guardar";
    }
}

function closeProfileModal() {
    document.getElementById("profile-modal").style.display = "none";
}

async function sendToNotion(ev, s3Prefix, accountId) {
    // Buscar notion_page_id en el profile del grupo correspondiente
    const group = (_accountsData || []).find(g =>
        g.accounts.some(a => a.account_id === accountId)
    );
    const groupId = group?.group_id;

    if (!groupId) {
        alert("No se encontró el grupo de esta cuenta. Asegúrate de que está registrada en Cuentas.");
        return;
    }

    // Leer profile para obtener notion_page_id
    let notionPageId = "";
    try {
        const res  = await fetch(`${API_URL}/profiles/${groupId}`, {
            headers: { "Authorization": `Bearer ${getToken()}` },
        });
        const data = await res.json();
        notionPageId = data.profile?.notion_page_id || "";
    } catch {}

    if (!notionPageId) {
        alert("Este cliente no tiene una página de Notion configurada.\n\nVe a Cuentas → Service Profile del cliente → añade el Page ID de Notion.");
        return;
    }

    const btn = ev.target.closest("button");
    const originalText = btn.innerHTML;
    btn.disabled  = true;
    btn.innerHTML = "⏳ Enviando...";

    try {
        const res = await fetch(`${API_URL}/notion/${s3Prefix}`, {
            method:  "POST",
            headers: { "Content-Type": "application/json", "Authorization": `Bearer ${getToken()}` },
            body:    JSON.stringify({ notion_page_id: notionPageId }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Error desconocido");

        btn.style.background = "rgba(16,185,129,0.12)";
        btn.style.borderColor = "rgba(16,185,129,0.3)";
        btn.style.color = "#34d399";
        btn.disabled = false;

        // No se abre la pestaña automáticamente: interrumpe, y si la sesión de
        // Notion no está activa en ese navegador solo enseña una pantalla de
        // login. El botón pasa a ser el enlace y lo abre quien quiera.
        if (data.url) {
            btn.innerHTML = "✅ Enviado · Abrir ↗";
            btn.title     = "Abrir la página en Notion";
            btn.onclick   = (e) => {
                e.stopPropagation();
                window.open(data.url, "_blank", "noopener");
            };
        } else {
            btn.innerHTML = "✅ Enviado";
        }
    } catch (err) {
        btn.disabled  = false;
        btn.innerHTML = originalText;
        alert(`Error al enviar a Notion: ${err.message}`);
    }
}

// ─── Users ───────────────────────────────────────────────────────────────────

function _escHtml(str) {
    return String(str).replace(/[&<>"']/g, c =>
        ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function loadUsers() {
    document.getElementById("users-container").innerHTML =
        `<p style="color:var(--text-secondary); font-size:14px;">Cargando...</p>`;
    try {
        const res = await fetch(`${API_URL}/users`, {
            headers: { "Authorization": `Bearer ${getToken()}` },
        });
        if (res.status === 401) { clearTokens(); showAuthScreen("login"); return; }
        const data = await res.json();
        renderUsers(data.users || []);
    } catch {
        document.getElementById("users-container").innerHTML =
            `<p style="color:#f472b6; font-size:14px;">Error al cargar los usuarios.</p>`;
    }
    loadUsersLog();
}

function renderUsers(users) {
    const container = document.getElementById("users-container");
    if (!users.length) {
        container.innerHTML = `<p style="color:var(--text-secondary); font-size:14px;">No hay usuarios registrados.</p>`;
        return;
    }
    const me = getUserEmail();
    const statusColors = {
        CONFIRMED:             { bg: "rgba(16,185,129,0.1)",  border: "rgba(16,185,129,0.3)",  text: "#34d399", label: "Activo" },
        FORCE_CHANGE_PASSWORD: { bg: "rgba(245,158,11,0.1)",  border: "rgba(245,158,11,0.3)",  text: "#fbbf24", label: "Pendiente login" },
        UNCONFIRMED:           { bg: "rgba(148,163,184,0.1)", border: "rgba(148,163,184,0.3)", text: "#94a3b8", label: "Sin confirmar" },
    };
    const thStyle = `padding:10px 16px; text-align:left; font-size:11px; font-weight:600; color:var(--text-secondary); text-transform:uppercase; letter-spacing:.05em; border-bottom:1px solid var(--border);`;
    const rows = users.map(u => {
        const s = statusColors[u.status] || statusColors["UNCONFIRMED"];
        const created = new Date(u.created_at).toLocaleString("es-ES", { dateStyle: "medium", timeStyle: "short" });
        const isMe = u.email === me;
        return `<tr style="border-bottom:1px solid var(--border);">
            <td style="padding:12px 16px; font-size:13px; color:var(--text-primary); font-weight:500;">${u.email}</td>
            <td style="padding:12px 16px;">
                <span style="font-size:11px; background:${s.bg}; color:${s.text}; border:1px solid ${s.border}; padding:2px 10px; border-radius:10px; font-weight:600;">${s.label}</span>
            </td>
            <td style="padding:12px 16px; font-size:12px; color:var(--text-secondary);">${created}</td>
            <td style="padding:12px 16px;">
                ${isMe
                    ? `<span style="font-size:12px; color:var(--text-secondary);">Tu cuenta</span>`
                    : `<button onclick="resetUserPassword('${u.email}')" style="font-size:12px; background:rgba(245,158,11,0.1); border:1px solid rgba(245,158,11,0.3); color:#fbbf24; padding:4px 10px; border-radius:6px; cursor:pointer; margin-right:6px;">🔑 Reset</button><button onclick="deleteUser('${u.email}')" style="font-size:12px; background:rgba(242,14,112,0.1); border:1px solid rgba(242,14,112,0.3); color:#f472b6; padding:4px 10px; border-radius:6px; cursor:pointer;">Eliminar</button>`}
            </td>
        </tr>`;
    }).join("");
    container.innerHTML = `
        <table style="width:100%; border-collapse:collapse;">
            <thead><tr>
                <th style="${thStyle}">Email</th>
                <th style="${thStyle}">Estado</th>
                <th style="${thStyle}">Creado</th>
                <th style="${thStyle}">Acciones</th>
            </tr></thead>
            <tbody>${rows}</tbody>
        </table>`;
}

let _usersLogData = [];

async function loadUsersLog() {
    const container = document.getElementById("users-log-container");
    try {
        const res = await fetch(`${API_URL}/users/log`, {
            headers: { "Authorization": `Bearer ${getToken()}` },
        });
        if (!res.ok) { container.innerHTML = ""; return; }
        const data = await res.json();
        _usersLogData = data.logs || [];
        filterUsersLog();
    } catch {
        container.innerHTML = "";
    }
}

function filterUsersLog() {
    const period = document.getElementById("users-log-period").value;
    let since = null;
    if (period === "day") {
        const d = new Date();
        d.setHours(0, 0, 0, 0);          // desde medianoche de hoy, hora local
        since = d.getTime();
    } else if (period === "week") {
        since = Date.now() - 7 * 86400000;
    } else if (period === "month") {
        since = Date.now() - 30 * 86400000;
    }

    let filtered = _usersLogData;
    if (since !== null) {
        filtered = _usersLogData.filter(l => {
            const t = Date.parse(l.timestamp);
            return !isNaN(t) && t >= since;
        });
    }

    const counter = document.getElementById("users-log-count");
    if (counter) {
        counter.textContent = filtered.length === _usersLogData.length
            ? `${_usersLogData.length} registro${_usersLogData.length === 1 ? "" : "s"}`
            : `${filtered.length} de ${_usersLogData.length} registros`;
    }
    renderUsersLog(filtered);
}

function renderUsersLog(logs) {
    const container = document.getElementById("users-log-container");
    if (!logs.length) {
        container.innerHTML = `<p style="color:var(--text-secondary); font-size:13px;">Sin actividad en el periodo seleccionado.</p>`;
        return;
    }
    container.innerHTML = logs.map(l => {
        const date = new Date(l.timestamp).toLocaleString("es-ES", { dateStyle: "medium", timeStyle: "short" });
        const colors = { CREATE: "#34d399", DELETE: "#f472b6", RESET_PASSWORD: "#fbbf24", RESEND_INVITE: "#60a5fa" };
        const icons  = { CREATE: "✅", DELETE: "🗑️", RESET_PASSWORD: "🔑", RESEND_INVITE: "📧" };
        const verbs  = { CREATE: "creó la cuenta de", DELETE: "eliminó la cuenta de", RESET_PASSWORD: "reseteó la contraseña de", RESEND_INVITE: "reenvió la invitación a" };
        const color = colors[l.action] || "#94a3b8";
        const icon  = icons[l.action] || "•";
        const verb  = verbs[l.action] || l.action;
        const actor = (l.user_email || "").trim();
        const actorHtml = actor
            ? `<span style="color:var(--text-primary); font-weight:500;">${_escHtml(actor)}</span>`
            : `<span style="color:var(--text-secondary); font-style:italic;" title="Registro anterior a la trazabilidad de autor">autor no registrado</span>`;
        return `<div style="display:flex; align-items:center; flex-wrap:wrap; gap:8px; padding:8px 0; border-bottom:1px solid var(--border); font-size:13px;">
            <span>${icon}</span>
            <span style="color:var(--text-secondary);">${date}</span>
            ${actorHtml}
            <span style="color:var(--text-secondary);">${verb}</span>
            <span style="color:${color}; font-weight:500;">${_escHtml(l.target || "")}</span>
        </div>`;
    }).join("");
}

function openAddUser() {
    document.getElementById("new-user-email").value = "";
    document.getElementById("add-user-error").style.display = "none";
    document.getElementById("add-user-modal").style.display = "flex";
}

function closeAddUser() {
    document.getElementById("add-user-modal").style.display = "none";
}

async function createUser() {
    const email = document.getElementById("new-user-email").value.trim().toLowerCase();
    const errorEl = document.getElementById("add-user-error");
    const btn = document.getElementById("add-user-btn");
    errorEl.style.display = "none";
    if (!email) { errorEl.textContent = "El email es requerido."; errorEl.style.display = "block"; return; }
    if (!email.endsWith("@altostratus.es")) {
        errorEl.textContent = "Solo se permiten correos @altostratus.es";
        errorEl.style.display = "block";
        return;
    }
    btn.disabled = true; btn.textContent = "Creando...";
    try {
        const res = await fetch(`${API_URL}/users`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": `Bearer ${getToken()}` },
            body: JSON.stringify({ email, user_email: getUserEmail() || "" }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Error al crear usuario");
        closeAddUser();
        loadUsers();
    } catch (err) {
        errorEl.textContent = err.message;
        errorEl.style.display = "block";
    } finally {
        btn.disabled = false; btn.textContent = "Crear usuario";
    }
}

async function deleteUser(email) {
    if (!confirm(`¿Eliminar el acceso de ${email}?\nEsta acción quedará registrada.`)) return;
    try {
        const res = await fetch(`${API_URL}/users/${encodeURIComponent(email)}?user_email=${encodeURIComponent(getUserEmail() || "")}`, {
            method: "DELETE",
            headers: { "Authorization": `Bearer ${getToken()}` },
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Error al eliminar");
        loadUsers();
    } catch (err) {
        alert(err.message);
    }
}

async function resetUserPassword(email) {
    if (!confirm(`¿Enviar email de acceso a ${email}?\nSi aún no ha entrado nunca, recibirá una nueva contraseña temporal con las instrucciones. Si ya tiene cuenta activa, recibirá un código para establecer una nueva contraseña.`)) return;
    try {
        const res = await fetch(`${API_URL}/users/${encodeURIComponent(email)}/reset?user_email=${encodeURIComponent(getUserEmail() || "")}`, {
            method: "POST",
            headers: { "Authorization": `Bearer ${getToken()}` },
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Error al resetear");
        alert(data.action === "RESEND_INVITE"
            ? `✅ Invitación reenviada a ${email} con una nueva contraseña temporal.`
            : `✅ Email de reset enviado a ${email}`);
        loadUsers();
    } catch (err) {
        alert(err.message);
    }
}

function openResetPassword() {
    document.getElementById("reset-email").value = "";
    document.getElementById("reset-code").value = "";
    document.getElementById("reset-newpwd").value = "";
    document.getElementById("reset-step2").style.display = "none";
    document.getElementById("reset-subtitle").textContent = "Introduce tu correo y te enviaremos un código de verificación.";
    showAuthScreen("resetpwd");
}

async function submitForgotPassword() {
    const email = document.getElementById("reset-email").value.trim();
    if (!email) { showAuthError("Introduce tu correo."); return; }
    const btn = document.getElementById("reset-send-btn");
    btn.disabled = true; btn.textContent = "Enviando...";
    document.getElementById("auth-error").style.display = "none";
    try {
        await cognitoRequest("AWSCognitoIdentityProviderService.ForgotPassword", {
            ClientId: CLIENT_ID,
            Username: email,
        });
        document.getElementById("reset-step2").style.display = "block";
        document.getElementById("reset-subtitle").textContent = "Te enviamos un código a tu correo. Introdúcelo junto con tu nueva contraseña.";
        document.getElementById("reset-code").focus();
    } catch (err) {
        showAuthError(_translateCognitoError(err.message));
    } finally {
        btn.disabled = false; btn.textContent = "Enviar código";
    }
}

async function submitResetPassword() {
    const email    = document.getElementById("reset-email").value.trim();
    const code     = document.getElementById("reset-code").value.trim();
    const password = document.getElementById("reset-newpwd").value;
    const btn      = document.getElementById("resetpwd-btn");
    if (!email || !code || !password) { showAuthError("Completa todos los campos."); return; }
    if (password.length < 8) { showAuthError("Mínimo 8 caracteres."); return; }
    btn.disabled = true; btn.textContent = "Restableciendo...";
    try {
        await cognitoRequest("AWSCognitoIdentityProviderService.ConfirmForgotPassword", {
            ClientId: CLIENT_ID,
            Username: email,
            ConfirmationCode: code,
            Password: password,
        });
        showAuthScreen("login");
        document.getElementById("login-email").value = email;
        alert("✅ Contraseña restablecida. Ya puedes iniciar sesión.");
    } catch (err) {
        showAuthError(_translateCognitoError(err.message));
    } finally {
        btn.disabled = false; btn.textContent = "Restablecer contraseña";
    }
}

function _translateCognitoError(msg) {
    if (!msg) return "Error de autenticación.";
    const map = {
        "User does not exist":              "El usuario no existe.",
        "Incorrect username or password":   "Email o contraseña incorrectos.",
        "Password attempts exceeded":       "Demasiados intentos. Espera unos minutos.",
        "User is not confirmed":            "Tu cuenta no ha sido verificada.",
        "User is disabled":                 "Tu cuenta ha sido desactivada.",
        "Invalid password":                 "La contraseña no cumple los requisitos (mín. 8 caracteres, mayúscula y número).",
        "Username/client id combination not found": "El usuario no existe.",
    };
    for (const [key, val] of Object.entries(map)) {
        if (msg.includes(key)) return val;
    }
    return msg;
}

// ─── UI helpers ───────────────────────────────────────────────────────────────

function switchTab(tab) {
    document.querySelectorAll(".tab-content").forEach(el => el.classList.remove("active"));
    document.querySelectorAll(".tab-btn").forEach(el => el.classList.remove("active"));
    document.getElementById("tab-" + tab).classList.add("active");
    document.querySelector(`[data-tab="${tab}"]`).classList.add("active");
}

function resetForm() {
    document.getElementById("form-section").style.display = "block";
    document.getElementById("results-section").style.display = "none";
    document.getElementById("accountSelect").value = "";
    document.getElementById("error-box").style.display = "none";
}

function setLoading(loading) {
    document.getElementById("btnText").style.display    = loading ? "none" : "flex";
    document.getElementById("btnLoading").style.display = loading ? "flex" : "none";
    document.getElementById("submitBtn").disabled       = loading;
}

// ─── Dashboard ────────────────────────────────────────────────────────────────

async function loadDashboard() {
    try {
        const res = await fetch(`${API_URL}/dashboard`, {
            headers: { "Authorization": `Bearer ${getToken()}` },
        });
        if (res.status === 401) { clearTokens(); showAuthScreen("login"); return; }
        const data = await res.json();
        renderDashboard(data);
    } catch {
        document.getElementById("dashboard-table").innerHTML =
            `<p style="color:#f472b6; font-size:14px;">Error al cargar el dashboard.</p>`;
    }
}

function renderDashboard(data) {
    _dashboardData = data;
    document.getElementById("dm-clients").textContent = data.total_clients ?? "—";
    document.getElementById("dm-accounts").textContent = data.total_accounts ?? "—";
    document.getElementById("dm-alerts").textContent = data.total_alerts ?? 0;
    document.getElementById("dm-score").textContent = data.avg_score != null ? data.avg_score : "—";

    const container = document.getElementById("dashboard-table");
    const todas = data.clients || [];
    if (!todas.length) {
        container.innerHTML = `<p style="color:var(--text-secondary); font-size:14px;">Sin cuentas registradas. Ve a Cuentas para añadir la primera.</p>`;
        return;
    }

    // Las cuentas sin analizar no tienen estado que enseñar. Con más de cien
    // registradas enterraban a las que sí importan, así que se muestran aparte.
    // Las analizadas van de peor a mejor puntuación: lo urgente, primero.
    const analizadas = todas.filter(c => c.score != null).sort((a, b) => a.score - b.score);
    const pendientes = todas.filter(c => c.score == null);
    const clients = (_dashboardVerTodas || !analizadas.length) ? todas : analizadas;

    const thStyle = `padding:10px 16px; text-align:left; font-size:11px; font-weight:600; color:var(--text-secondary); text-transform:uppercase; letter-spacing:.05em; border-bottom:1px solid var(--border);`;
    const rows = clients.map(c => {
        const scoreColor = c.score == null ? "#6B7280" : c.score >= 80 ? "#34d399" : c.score >= 50 ? "#fbbf24" : "#f472b6";
        const scoreBg = c.score == null ? "rgba(107,114,128,0.1)" : c.score >= 80 ? "rgba(16,185,129,0.1)" : c.score >= 50 ? "rgba(245,158,11,0.1)" : "rgba(242,14,112,0.1)";
        const scoreLabel = c.score != null ? c.score : "—";
        const dot = c.score == null ? "⚪" : c.score >= 80 ? "🟢" : c.score >= 50 ? "🟡" : "🔴";
        const lastDate = c.last_analysis ? _timeAgo(c.last_analysis) : "Sin análisis";
        return `<tr style="border-bottom:1px solid var(--border);">
            <td style="padding:11px 16px; font-size:13px;">
                <div style="display:flex; align-items:center; gap:8px;">
                    <span style="width:8px; height:8px; border-radius:50%; background:${c.color};"></span>
                    <span style="font-weight:500; color:var(--text-primary);">${c.group_name}</span>
                    <span style="color:var(--text-secondary); font-size:12px;">/ ${c.account_name}</span>
                </div>
            </td>
            <td style="padding:11px 16px; font-size:12px; font-family:monospace; color:var(--text-secondary);">${c.account_id}</td>
            <td style="padding:11px 16px; font-size:12px; color:var(--text-secondary);">${c.region}</td>
            <td style="padding:11px 16px;">
                <span style="display:inline-flex; align-items:center; gap:4px; font-size:12px; font-weight:600; color:${scoreColor}; background:${scoreBg}; border:1px solid ${scoreColor}33; padding:3px 10px; border-radius:10px;">
                    ${dot} ${scoreLabel}
                </span>
            </td>
            <td style="padding:11px 16px; font-size:12px; color:var(--text-secondary);">${c.alerts || 0}</td>
            <td style="padding:11px 16px; font-size:12px; color:var(--text-secondary);">${lastDate}</td>
        </tr>`;
    }).join("");

    let pie = "";
    if (pendientes.length && analizadas.length) {
        pie = _dashboardVerTodas
            ? `<div style="padding:14px 16px; border-top:1px solid var(--border); text-align:center;">
                   <a onclick="toggleDashboardPendientes()" style="color:#60a5fa; cursor:pointer; font-size:13px;">
                       Ocultar las ${pendientes.length} cuentas sin analizar
                   </a>
               </div>`
            : `<div style="padding:14px 16px; border-top:1px solid var(--border); text-align:center;">
                   <span style="color:var(--text-secondary); font-size:13px;">
                       ${pendientes.length} cuentas registradas todavía sin analizar
                   </span>
                   <a onclick="toggleDashboardPendientes()" style="color:#60a5fa; cursor:pointer; font-size:13px; margin-left:8px;">
                       Ver todas
                   </a>
               </div>`;
    }

    container.innerHTML = `
        <table style="width:100%; border-collapse:collapse;">
            <thead><tr>
                <th style="${thStyle}">Cliente / Cuenta</th>
                <th style="${thStyle}">Account ID</th>
                <th style="${thStyle}">Región</th>
                <th style="${thStyle}">Health Score</th>
                <th style="${thStyle}">Alertas</th>
                <th style="${thStyle}">Último análisis</th>
            </tr></thead>
            <tbody>${rows}</tbody>
        </table>${pie}`;
}

let _dashboardVerTodas = false;
let _dashboardData = null;

function toggleDashboardPendientes() {
    _dashboardVerTodas = !_dashboardVerTodas;
    if (_dashboardData) renderDashboard(_dashboardData);
}

// ─── Dashboard Tabs & Alerts ────────────────────────────────────────────────

function switchDashboardTab(tab) {
    document.getElementById('dashboard-tab-summary').style.display = tab === 'summary' ? 'block' : 'none';
    document.getElementById('dashboard-tab-alerts').style.display = tab === 'alerts' ? 'block' : 'none';
    document.getElementById('dtab-summary').classList.toggle('active', tab === 'summary');
    document.getElementById('dtab-alerts').classList.toggle('active', tab === 'alerts');
    if (tab === 'alerts') loadAlerts();
    if (tab === 'summary') drawArchDiagram();
}

let _alertsData = [];

async function loadAlerts() {
    try {
        const res = await fetch(`${API_URL}/alerts`, {
            headers: { "Authorization": `Bearer ${getToken()}` },
        });
        if (res.status === 401) { clearTokens(); showAuthScreen("login"); return; }
        const data = await res.json();
        _alertsData = data.alerts || [];
        populateAlertAccountFilter();
        renderAlerts(_alertsData);
    } catch {
        document.getElementById("alerts-table-container").innerHTML =
            `<p style="color:#f472b6; font-size:14px;">Error al cargar alertas.</p>`;
    }
}

function populateAlertAccountFilter() {
    const select = document.getElementById('alert-filter-account');
    const accounts = [...new Set(_alertsData.map(a => a.account_name))].sort();
    select.innerHTML = '<option value="">Todas las cuentas</option>' +
        accounts.map(n => `<option value="${n}">${n}</option>`).join('');
}

function filterAlerts() {
    const severity = document.getElementById('alert-filter-severity').value;
    const account = document.getElementById('alert-filter-account').value;
    let filtered = _alertsData;
    if (severity) filtered = filtered.filter(a => a.severity === severity);
    if (account) filtered = filtered.filter(a => a.account_name === account);
    renderAlerts(filtered);
}

function renderAlerts(alerts) {
    const container = document.getElementById('alerts-table-container');
    if (!alerts.length) {
        container.innerHTML = `<p style="color:var(--text-secondary); font-size:14px;">✅ No hay alertas activas con los filtros seleccionados.</p>`;
        return;
    }

    const severityBadge = (s) => {
        const map = {
            critical: { icon: '🔴', label: 'Crítica', color: '#f472b6', bg: 'rgba(242,14,112,0.1)' },
            high:     { icon: '🟠', label: 'Alta',    color: '#fb923c', bg: 'rgba(251,146,60,0.1)' },
            medium:   { icon: '🟡', label: 'Media',   color: '#fbbf24', bg: 'rgba(251,191,36,0.1)' },
            low:      { icon: '⚪', label: 'Baja',    color: '#94a3b8', bg: 'rgba(148,163,184,0.1)' },
            info:     { icon: 'ℹ️', label: 'Info',    color: '#60a5fa', bg: 'rgba(96,165,250,0.1)' },
        };
        const m = map[s] || map.info;
        return `<span style="display:inline-flex;align-items:center;gap:4px;font-size:11px;font-weight:600;color:${m.color};background:${m.bg};border:1px solid ${m.color}33;padding:3px 9px;border-radius:10px;">${m.icon} ${m.label}</span>`;
    };

    // Agrupar por cuenta
    const groups = {};
    alerts.forEach(a => {
        const key = a.account_id || 'unknown';
        if (!groups[key]) groups[key] = { ...a, alerts: [] };
        groups[key].alerts.push(a);
    });

    const scoreIcon = (count) => count >= 7 ? '🔴' : count >= 3 ? '🟡' : '🟢';

    const html = Object.values(groups).map((g, i) => {
        const thStyle = `padding:8px 12px; text-align:left; font-size:11px; font-weight:600; color:var(--text-secondary); text-transform:uppercase; letter-spacing:.05em; border-bottom:1px solid var(--border);`;
        const rows = g.alerts.map(a => `<tr style="border-bottom:1px solid var(--border);">
            <td style="padding:8px 12px;">${severityBadge(a.severity)}</td>
            <td style="padding:8px 12px; font-size:12px; color:var(--text-secondary);">${a.type || ''}</td>
            <td style="padding:8px 12px; font-size:12px; color:var(--text-primary); font-family:monospace;">${a.resource || ''}</td>
            <td style="padding:8px 12px; font-size:13px; color:var(--text-secondary);">${a.msg || ''}</td>
        </tr>`).join('');

        return `<div style="border:1px solid var(--border); border-radius:10px; margin-bottom:10px; overflow:hidden;">
            <div onclick="this.nextElementSibling.style.display = this.nextElementSibling.style.display === 'none' ? 'block' : 'none'; this.querySelector('.chevron').textContent = this.nextElementSibling.style.display === 'none' ? '▶' : '▼';"
                 style="padding:14px 18px; cursor:pointer; display:flex; align-items:center; gap:12px; background:rgba(255,255,255,0.02); user-select:none;">
                <span class="chevron" style="font-size:10px; color:var(--text-secondary);">▶</span>
                <span style="width:10px; height:10px; border-radius:50%; background:${g.color || '#0166ff'};"></span>
                <span style="font-size:13px; font-weight:600; color:var(--text-primary);">${g.group_name || ''} / ${g.account_name || g.account_id}</span>
                <span style="font-size:12px; color:var(--text-secondary); font-family:monospace;">${g.account_id}</span>
                <span style="margin-left:auto; font-size:12px; color:var(--text-secondary);">${scoreIcon(g.alerts.length)} ${g.alerts.length} alerta${g.alerts.length !== 1 ? 's' : ''}</span>
            </div>
            <div style="display:none; padding:0 12px 12px;">
                <table style="width:100%; border-collapse:collapse;">
                    <thead><tr>
                        <th style="${thStyle}">Severidad</th>
                        <th style="${thStyle}">Tipo</th>
                        <th style="${thStyle}">Recurso</th>
                        <th style="${thStyle}">Descripción</th>
                    </tr></thead>
                    <tbody>${rows}</tbody>
                </table>
            </div>
        </div>`;
    }).join('');

    container.innerHTML = `
        <div style="font-size:12px; color:var(--text-secondary); margin-bottom:12px;">${alerts.length} alerta${alerts.length !== 1 ? 's' : ''} en ${Object.keys(groups).length} cuenta${Object.keys(groups).length !== 1 ? 's' : ''}</div>
        ${html}`;
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
