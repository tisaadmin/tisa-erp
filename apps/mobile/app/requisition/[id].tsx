import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Alert, Image, Pressable, ScrollView, Text, View } from 'react-native';
import { Badge, Btn, C, Card, Input, Screen, s, useFetch } from '../../src/components/ui';
import { api } from '../../src/lib/api';
import { useAuth } from '../../src/lib/auth';
import { fileUrl } from '../../src/lib/api';
import { fmtDate, fmtDateTime, label } from '../../src/lib/format';

const STEPS = ['PENDING', 'APPROVED', 'IN_PROGRESS', 'FULFILLED'] as const;
const STEP_LABEL: Record<string, string> = { PENDING: 'Raised', APPROVED: 'Approved', IN_PROGRESS: 'In progress', FULFILLED: 'Fulfilled' };

/** A requisition in full: where it stands, what was asked for and what has been sent, office notes and history. */
export default function RequisitionScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useFetch<any>(`/requisitions/${id}`);
  const me = useAuth().user?.id;
  const r = q.data;
  if (!r) return <Screen><Text style={s.muted}>{q.error ?? 'Loading…'}</Text></Screen>;
  const rejected = r.status === 'REJECTED';
  const returned = r.status === 'RETURNED';
  const at = STEPS.indexOf(r.status);
  return (
    <Screen onRefresh={q.reload} refreshing={q.loading}>
      <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap' }}><Badge text={r.status} /><Badge text={r.priority} /><Badge text={r.type} tone="gray" /></View>
      <Text style={s.h1}>{r.number}</Text>
      <Text style={s.muted}>Raised {fmtDateTime(r.createdAt)}{r.requiredBy ? ` · needed by ${fmtDate(r.requiredBy)}` : ''}</Text>

      {returned && (
        <Card>
          <Text style={{ color: '#991b1b', fontWeight: '700' }}>Sent back{r.actionBy?.name ? ` by ${r.actionBy.name}` : ''}{r.actionAt ? ` · ${fmtDateTime(r.actionAt)}` : ''}</Text>
          {!!r.actionNote && <Text style={{ color: C.text, marginTop: 4 }}>“{r.actionNote}”</Text>}
          {r.raisedById === me && <Btn title="Make changes & resubmit" icon="create" onPress={() => router.push(`/requisition/new?edit=${r.id}` as never)} />}
        </Card>
      )}
      {r.status === 'ON_HOLD' && (
        <Card>
          <Text style={{ color: '#92400e', fontWeight: '700' }}>On hold{r.actionBy?.name ? ` — ${r.actionBy.name}` : ''}{r.actionAt ? ` · ${fmtDateTime(r.actionAt)}` : ''}</Text>
          {!!r.actionNote && <Text style={{ color: C.text, marginTop: 4 }}>“{r.actionNote}”</Text>}
        </Card>
      )}
      {/* progress */}
      {!returned && <Card>
        {rejected
          ? <Text style={{ color: '#b91c1c', fontWeight: '700' }}>Rejected{r.actionBy?.name ? ` by ${r.actionBy.name}` : ''}{r.actionAt ? ` · ${fmtDateTime(r.actionAt)}` : ''}</Text>
          : <View style={{ flexDirection: 'row', alignItems: 'center' }}>
              {STEPS.map((st, i) => (
                <View key={st} style={{ flex: 1, alignItems: 'center' }}>
                  <View style={{ width: 22, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center', backgroundColor: i <= at ? C.brand : '#e2e8f0' }}>
                    <Text style={{ color: i <= at ? '#fff' : '#64748b', fontSize: 11, fontWeight: '700' }}>{i + 1}</Text>
                  </View>
                  <Text style={{ fontSize: 11, marginTop: 4, color: i <= at ? C.text : '#94a3b8', textAlign: 'center' }}>{STEP_LABEL[st]}</Text>
                </View>
              ))}
            </View>}
        {!!r.actionNote && (
          <View style={{ marginTop: 10, padding: 10, borderRadius: 8, backgroundColor: rejected ? '#fef2f2' : '#f0f9ff' }}>
            <Text style={{ fontSize: 12, color: '#64748b' }}>Note from {r.actionBy?.name ?? 'the office'}</Text>
            <Text style={{ color: C.text }}>{r.actionNote}</Text>
          </View>
        )}
      </Card>}

      <Card title="Details">
        <KV k="Client" v={r.client?.name ?? 'Not assigned yet'} />
        <KV k="Site" v={r.site?.name ?? 'Not assigned yet'} />
        {r.ticket && <Pressable onPress={() => router.push(`/ticket/${r.ticket.id}`)}><KV k="Ticket" v={`${r.ticket.number} ›`} link /></Pressable>}
        {r.order && <KV k="Project" v={r.order.number} />}
        <KV k="Raised by" v={r.raisedBy?.name} />
        <Text style={{ color: C.text, marginTop: 6 }}>{r.description}</Text>
      </Card>

      {!!r.items?.length && (
        <Card title="Material">
          <View style={{ flexDirection: 'row', paddingBottom: 4, borderBottomWidth: 1, borderBottomColor: '#e2e8f0' }}>
            <Text style={[s.muted, { flex: 1 }]}>Item</Text><Text style={[s.muted, { width: 70, textAlign: 'right' }]}>Asked</Text><Text style={[s.muted, { width: 70, textAlign: 'right' }]}>Sent</Text>
          </View>
          {r.items.map((i: any) => (
            <View key={i.id}>
            <View style={{ flexDirection: 'row', paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: '#f1f5f9' }}>
              <Text style={{ flex: 1, color: C.text }}>{i.description}</Text>
              <Text style={{ width: 70, textAlign: 'right', color: C.text }}>{i.qty} {i.unit}</Text>
              <Text style={{ width: 70, textAlign: 'right', fontWeight: '700', color: i.issuedQty >= i.qty ? '#047857' : i.issuedQty > 0 ? '#b45309' : '#94a3b8' }}>{i.issuedQty ?? 0}</Text>
            </View>
            {Number(i.excessQty) > 0 && <Text style={[s.muted, { color: '#92400e' }]}>Extra {i.excessQty} {i.unit} ({i.excessAction === 'QUOTE' ? 'client pays — quotation' : 'internal — accessories'}): {i.excessStatus === 'PENDING' ? 'waiting for approval' : i.excessStatus === 'APPROVED' ? 'approved, added to accessories' : i.excessStatus === 'QUOTED' ? 'quotation made for the client' : 'rejected'}</Text>}
            </View>
          ))}
        </Card>
      )}

      <Comments id={r.id} comments={r.comments ?? []} me={me} onSent={q.reload} />

      {!!r.history?.length && (
        <Card title="History">
          {r.history.map((h: any, k: number) => (
            <View key={k} style={{ flexDirection: 'row', gap: 10, paddingVertical: 6 }}>
              <View style={{ width: 8, height: 8, borderRadius: 4, marginTop: 6, backgroundColor: C.brand }} />
              <View style={{ flex: 1 }}>
                <Text style={{ color: C.text, fontWeight: '600' }}>{h.label}{h.by ? ` — ${h.by}` : ''}</Text>
                <Text style={s.muted}>{fmtDateTime(h.at)}</Text>
                {!!h.note && <Text style={{ color: C.text }}>{h.note}</Text>}
              </View>
            </View>
          ))}
        </Card>
      )}

      {!!r.photos?.length && (
        <Card title={`Photos (${r.photos.length})`}>
          <ScrollView horizontal contentContainerStyle={{ gap: 8 }}>
            {r.photos.map((p: any) => <Image key={p.id} source={{ uri: fileUrl(p.id) }} style={{ width: 120, height: 120, borderRadius: 8, backgroundColor: '#e2e8f0' }} />)}
          </ScrollView>
        </Card>
      )}
      <Text style={[s.muted, { textAlign: 'center' }]}>{label(r.type)} requisition · pull down to refresh</Text>
    </Screen>
  );
}

function KV({ k, v, link }: { k: string; v?: string | null; link?: boolean }) {
  return (
    <View style={{ flexDirection: 'row', paddingVertical: 3 }}>
      <Text style={[s.muted, { width: 90 }]}>{k}</Text>
      <Text style={{ flex: 1, color: link ? C.brand : C.text }}>{v ?? '—'}</Text>
    </View>
  );
}

const ACTION_TAG: Record<string, string> = { correct: 'Corrected', 'send-back': 'Sent back', hold: 'Put on hold', resume: 'Taken off hold', reject: 'Rejected', approve: 'Approved', start: 'Work started', fulfil: 'Fulfilled' };
/** Back-and-forth on the requisition — requester, approver, stores, purchase. */
function Comments({ id, comments, me, onSent }: { id: string; comments: any[]; me?: string; onSent: () => void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async () => {
    if (!text.trim()) return;
    setBusy(true);
    try { await api(`/requisitions/${id}/comments`, { method: 'POST', body: { body: text.trim() } }); setText(''); onSent(); }
    catch (e) { Alert.alert('Could not send', (e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Card title={`Comments${comments.length ? ` (${comments.length})` : ''}`}>
      {comments.length === 0 && <Text style={s.muted}>No comments yet. Ask a question or give an update — everyone on this requisition is notified.</Text>}
      {comments.map((c) => (
        <View key={c.id} style={{ marginVertical: 4, padding: 10, borderRadius: 10, backgroundColor: c.userId === me ? '#e0f2fe' : '#f1f5f9', marginLeft: c.userId === me ? 30 : 0, marginRight: c.userId === me ? 0 : 30 }}>
          <Text style={{ fontSize: 12, color: '#64748b' }}><Text style={{ fontWeight: '700', color: C.text }}>{c.name}</Text> · {fmtDateTime(c.at)}{c.action ? ` · ${ACTION_TAG[c.action] ?? c.action}` : ''}</Text>
          <Text style={{ color: C.text, marginTop: 2 }}>{c.body}</Text>
        </View>
      ))}
      <Input value={text} onChangeText={setText} placeholder="Write a comment…" multiline style={{ minHeight: 60, marginTop: 8 }} />
      <Btn title="Send" icon="send" busy={busy} disabled={!text.trim()} onPress={send} />
    </Card>
  );
}
