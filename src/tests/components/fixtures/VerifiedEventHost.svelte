<script lang="ts">
  import { Event, NostrApp } from '$lib/components/index.js';

  export let relays: string[];
  export let id: string;
</script>

<!-- `NostrApp` builds the client here, so its verifier is the one that runs. -->
<NostrApp {relays}>
  <Event queryKey={['VerifiedEventHost', id]} {id} let:event>
    <div data-testid="content">{event.content}</div>
    <div slot="nodata" data-testid="nodata">nodata</div>
  </Event>
</NostrApp>
