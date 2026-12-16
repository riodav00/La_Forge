import { useState, type FormEvent } from 'react';
import { api, type User } from '../api.ts';
import { ErrorMsg } from '../components.tsx';
import { Logo } from '../icons.tsx';
import { applySkin } from '../skin.ts';

export function LoginPage({ onLogin }: { onLogin: (u: User) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const r = await api<{ user: User; skin?: string }>('/api/auth/login', { body: { username, password } });
      applySkin(r.skin);
      onLogin(r.user);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <form className="carte connexion" onSubmit={submit}>
      <h1><Logo /> La Forge</h1>
      <p className="sous-titre">Créez vos petits outils en toute sécurité.</p>
      <label className="champ">
        Identifiant
        <input type="text" value={username} onChange={(e) => setUsername(e.target.value)} autoFocus autoComplete="username" />
      </label>
      <label className="champ">
        Mot de passe
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
      </label>
      <ErrorMsg error={error} />
      <button className="btn" type="submit" style={{ width: '100%', justifyContent: 'center' }}>Se connecter</button>
      <p className="aide">Comptes de démonstration : alice / alice, bob / bob, admin / admin</p>
    </form>
  );
}
