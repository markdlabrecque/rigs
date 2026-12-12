import { Schema } from 'effect';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { ConversationResponse, MessagesResponse, SeatsResponse, SendToSeatResponse, UserMailResponse } from '../api.ts';
import { useDesktop } from './desktop.ts';
import { parseHash } from './link.ts';
import type { Target } from './link.ts';
import { seatNotice, sendNote } from './notice.ts';
import type { SeatState } from './notice.ts';
import { runningTeams } from './teams.ts';

const POLL_MS = 1500;

interface Poll<A> {
  readonly data: A | undefined;
  readonly error: string | undefined;
}

/** Polls `url` every 1.5 s . A failed poll sets `error` and keeps the last good `data`. */
const usePoll = <A, I>(url: string, schema: Schema.Codec<A, I>): Poll<A> => {
  const [state, setState] = useState<Poll<A>>({ data: undefined, error: undefined });
  useEffect(() => {
    let live = true;
    const poll = async () => {
      try {
        const response = await fetch(url);
        const json: unknown = await response.json();
        if (!response.ok) {
          const reason = Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }))(json);
          throw new Error(reason.error);
        }
        const data = Schema.decodeUnknownSync(schema)(json);
        if (live) {
          setState({ data, error: undefined });
        }
      } catch (error) {
        if (live) {
          const message = error instanceof Error ? error.message : String(error);
          setState((previous) => ({ data: previous.data, error: `${url}: ${message}` }));
        }
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [url, schema]);
  return state;
};

const time = (epoch: number) => new Date(epoch).toLocaleTimeString();

const Picker = (props: {
  readonly title: string;
  readonly items: ReadonlyArray<{ readonly id: string; readonly note?: string; readonly className?: string }>;
  readonly selected: string | null;
  readonly onPick: (id: string) => void;
}) => (
  <section>
    <h2>{props.title}</h2>
    <ul>
      {props.items.map((item) => (
        <li key={item.id}>
          <button
            type="button"
            className={item.className}
            aria-pressed={item.id === props.selected}
            onClick={() => props.onPick(item.id)}
          >
            {item.id}
            {item.note === undefined ? null : <span className="state">{item.note}</span>}
          </button>
        </li>
      ))}
    </ul>
  </section>
);

const Conversation = (props: { readonly seat: string }) => {
  const { data, error } = useConversation(props.seat);
  return (
    <section>
      <h2>Conversation: {props.seat}</h2>
      {error === undefined ? null : <div className="error">{error}</div>}
      {data?.entries.length === 0 ? <p>No conversation yet.</p> : null}
      {data?.entries.map((entry, index) => (
        <div className={`entry ${entry.kind}`} key={index}>
          <small>
            {entry.kind === 'tool_use' ? `tool use: ${entry.tool}` : entry.kind.replace('_', ' ')} {entry.timestamp}
          </small>
          {entry.kind === 'tool_use' ? entry.input : entry.text}
        </div>
      ))}
    </section>
  );
};

const SendBox = (props: { readonly seat: string; readonly state: SeatState | undefined }) => {
  const note = props.state === undefined ? undefined : sendNote(props.state);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState<{ readonly text: string; readonly failed: boolean } | undefined>(undefined);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (text.trim() === '') {
      return;
    }
    setSending(true);
    try {
      const response = await fetch(`/api/seats/${encodeURIComponent(props.seat)}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body: text }),
      });
      const json: unknown = await response.json().catch(() => undefined);
      if (!response.ok) {
        const reason = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }))(json);
        throw new Error(reason._tag === 'Some' ? reason.value.error : `HTTP ${response.status}`);
      }
      const sent = Schema.decodeUnknownSync(SendToSeatResponse)(json);
      setText('');
      setStatus({ text: `Sent ${sent.id} (${sent.state})`, failed: false });
    } catch (error) {
      setStatus({ text: error instanceof Error ? error.message : String(error), failed: true });
    } finally {
      setSending(false);
    }
  };
  return (
    <form className="send" onSubmit={(event) => void submit(event)}>
      <label>
        Message to {props.seat}
        <textarea value={text} onChange={(event) => setText(event.target.value)} rows={3} />
      </label>
      {note === undefined ? null : <div className={`send-note ${props.state}`}>{note}</div>}
      <button type="submit" disabled={sending || text.trim() === ''}>
        Send
      </button>
      {status === undefined ? null : <div className={status.failed ? 'error' : 'note'}>{status.text}</div>}
    </form>
  );
};

const useConversation = (seat: string) =>
  usePoll(`/api/seats/${encodeURIComponent(seat)}/conversation`, ConversationResponse);

const MessageLog = (props: { readonly team: string }) => {
  const { data, error } = usePoll(`/api/teams/${encodeURIComponent(props.team)}/messages`, MessagesResponse);
  return (
    <section className="log">
      <h2>Message log: {props.team}</h2>
      {error === undefined ? null : <div className="error">{error}</div>}
      {data?.messages.length === 0 ? <p>No messages.</p> : null}
      {data?.messages.map((message) => (
        <div className="msg" key={message.id}>
          <small>
            {message.sender} to {message.recipient} [{message.state}] {time(message.created_at)}
          </small>
          {message.body}
        </div>
      ))}
    </section>
  );
};

const UserMail = (props: { readonly mailId: number | undefined } & Poll<typeof UserMailResponse.Type>) => {
  const { data, error } = props;
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const markDone = async (id: number) => {
    try {
      const response = await fetch(`/api/user/messages/${id}/done`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (!response.ok) {
        const json: unknown = await response.json().catch(() => undefined);
        const reason = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }))(json);
        throw new Error(reason._tag === 'Some' ? reason.value.error : `HTTP ${response.status}`);
      }
      setFailure(undefined);
    } catch (error_) {
      setFailure(error_ instanceof Error ? error_.message : String(error_));
    }
  };
  const known = props.mailId !== undefined && data?.messages.some((message) => message.id === props.mailId) === true;
  useEffect(() => {
    const element = props.mailId === undefined || !known ? null : document.getElementById(`mail-${props.mailId}`);
    if (element === null) {
      return;
    }
    element.scrollIntoView({ block: 'center' });
    element.classList.add('highlight');
    const timer = setTimeout(() => element.classList.remove('highlight'), 2000);
    return () => {
      clearTimeout(timer);
      element.classList.remove('highlight');
    };
  }, [props.mailId, known]);
  return (
    <section className="log">
      <h2>Mail to you</h2>
      {error === undefined ? null : <div className="error">{error}</div>}
      {failure === undefined ? null : <div className="error">{failure}</div>}
      {data?.messages.length === 0 ? <p>No mail.</p> : null}
      {data?.messages.map((message) => (
        <div className="msg" id={`mail-${message.id}`} key={message.id}>
          <small>From {message.sender}</small>
          {message.body}
          <button type="button" className="done" onClick={() => void markDone(message.id)}>
            Done
          </button>
        </div>
      ))}
    </section>
  );
};

export const App = () => {
  const seats = usePoll('/api/seats', SeatsResponse);
  const mail = usePoll('/api/user/messages', UserMailResponse);
  useDesktop(seats.data, mail.data);
  const [pickedTeam, setPickedTeam] = useState<string | null>(null);
  const [pickedSeat, setPickedSeat] = useState<string | null>(null);
  const [target, setTarget] = useState<Target | undefined>(() => parseHash(location.hash));
  useEffect(() => {
    const onHash = () => setTarget(parseHash(location.hash));
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);
  // Drops the link (and its hash, so following the same link again changes it) when the person picks a team or seat.
  const clearTarget = () => {
    setTarget(undefined);
    history.replaceState(null, '', location.pathname + location.search);
  };
  // While a seat link is set and the daemon lists that seat, it decides the team and seat shown; a pick clears it.
  const linkedSeat = target?.kind === 'seat' ? target.seat : undefined;
  const linkedTeam = seats.data?.teams.find((g) => g.team !== null && g.seats.some((s) => s.seat === linkedSeat))?.team;
  const linked = linkedSeat !== undefined && linkedTeam !== undefined && linkedTeam !== null;
  const team = linked ? linkedTeam : pickedTeam;
  const seat = linked ? linkedSeat : pickedSeat;
  const teams = seats.data === undefined ? [] : runningTeams(seats.data);
  const teamSeats = seats.data?.teams.find((group) => group.team === team)?.seats ?? [];
  const seatState = teamSeats.find((s) => s.seat === seat)?.state;
  const notice = seat === null || seatState === undefined ? undefined : seatNotice(seat, seatState);
  return (
    <>
      <header>
        <strong>Crew</strong>
      </header>
      {seats.error === undefined ? null : <div className="error">{seats.error}</div>}
      <main>
        <UserMail mailId={target?.kind === 'mail' ? target.id : undefined} data={mail.data} error={mail.error} />
        <Picker
          title="Teams"
          items={teams.map((id) => ({ id }))}
          selected={team}
          onPick={(id) => {
            setPickedTeam(id);
            setPickedSeat(null);
            clearTarget();
          }}
        />
        {team === null ? (
          <p>Pick a team.</p>
        ) : (
          <Picker
            title="Seats"
            items={teamSeats.map((s) => ({
              id: s.seat,
              note: s.state,
              className: s.state === 'blocked' || s.state === 'dead' ? `seat-${s.state}` : '',
            }))}
            selected={seat}
            onPick={(id) => {
              setPickedTeam(team);
              setPickedSeat(id);
              clearTarget();
            }}
          />
        )}
        {seat === null ? null : (
          <div>
            {notice === undefined ? null : (
              <div className={`notice ${seatState}`} role="status">
                {notice}
              </div>
            )}
            <Conversation key={seat} seat={seat} />
            <SendBox key={`send-${seat}`} seat={seat} state={seatState} />
          </div>
        )}
        {team === null ? null : <MessageLog key={team} team={team} />}
      </main>
    </>
  );
};
