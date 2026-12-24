<?php
/**
 * Plugin Name: my-form contact form
 * Description: [my_form] shortcode posting to your self-hosted my-form backend.
 * Version: 1.0.0
 *
 * Install: copy this file to wp-content/plugins/my-form-shortcode.php and
 * activate it, then put [my_form] in any page. Replace form.example.com
 * with your my-form deployment and add your site origin to ALLOWED_ORIGINS
 * on the backend.
 */

if (!defined('ABSPATH')) {
    exit;
}

add_shortcode('my_form', function () {
    ob_start();
    ?>
    <form id="contact-form" action="https://form.example.com/contact" method="POST" enctype="multipart/form-data">
      <p><label>Name <input name="name" required minlength="2" maxlength="100" autocomplete="name"></label></p>
      <p><label>Email <input name="email" type="email" required maxlength="254" autocomplete="email"></label></p>
      <p><label>Subject <input name="subject" maxlength="150"></label></p>
      <p><label>Message <textarea name="message" required minlength="10" maxlength="2000" rows="6"></textarea></label></p>
      <p><label>Attachment <input name="attachment" type="file" accept=".pdf,.png,.jpg,.jpeg,.txt"></label></p>

      <!-- Anti-bot honeypot: do not remove, do not make visible. -->
      <div style="position:absolute;left:-9999px;" aria-hidden="true">
        <label>Leave this field empty <input name="website" tabindex="-1" autocomplete="off"></label>
      </div>

      <p><label><input type="checkbox" name="privacy" required> I have read and accept the privacy policy.</label></p>
      <p><button type="submit">Send</button></p>
      <p id="form-status" role="status" aria-live="polite"></p>
    </form>
    <p><small>Powered by <a href="https://github.com/mirconegri/my-form">my-form</a></small></p>
    <script>
    document.getElementById('contact-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      var form = e.target;
      var status = document.getElementById('form-status');
      status.textContent = 'Sending...';
      try {
        var res = await fetch(form.action, {
          method: 'POST',
          headers: { 'Accept': 'application/json' },
          body: new FormData(form)
        });
        var data = await res.json().catch(function () { return {}; });
        if (res.ok && data.ok) {
          status.textContent = 'Thanks! Message sent.';
          form.reset();
        } else if (res.status === 429) {
          status.textContent = 'Too many messages. Try again in 15 minutes.';
        } else {
          status.textContent = 'Check the fields and try again.';
        }
      } catch (err) {
        status.textContent = 'Network error. Try again in a moment.';
      }
    });
    </script>
    <?php
    return ob_get_clean();
});
