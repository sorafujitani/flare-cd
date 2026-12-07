import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { getToken, setToken, useRoute } from "./api.ts";
import { AppDetail } from "./components/AppDetail.tsx";
import { AppList } from "./components/AppList.tsx";
import "./styles.css";

function TokenControl() {
  const [value, setValue] = useState(getToken());
  const [editing, setEditing] = useState(false);
  if (!editing) {
    return (
      <button
        type="button"
        className="secondary small"
        aria-label={getToken() ? "Change API token" : "Set API token"}
        onClick={() => setEditing(true)}
      >
        {getToken() ? "API token ✓" : "Set API token"}
      </button>
    );
  }
  return (
    <form
      className="token"
      onSubmit={(e) => {
        e.preventDefault();
        setToken(value.trim());
        setEditing(false);
        window.location.reload();
      }}
    >
      <input
        type="password"
        aria-label="API bearer token"
        autoComplete="off"
        placeholder="Bearer token"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        autoFocus
      />
      <button type="submit" className="small">
        Save
      </button>
      <button
        type="button"
        className="secondary small"
        onClick={() => {
          setValue(getToken());
          setEditing(false);
        }}
      >
        Cancel
      </button>
    </form>
  );
}

function App() {
  const route = useRoute();
  return (
    <>
      <nav className="top" aria-label="Main">
        <a href="#/" className="brand">
          <img src="/favicon.svg" alt="" width={22} height={22} /> flare-cd
        </a>
        <span className="muted">GitOps for Cloudflare</span>
        <div className="spacer" />
        <TokenControl />
      </nav>
      <main>{route.app ? <AppDetail name={route.app} /> : <AppList />}</main>
    </>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
